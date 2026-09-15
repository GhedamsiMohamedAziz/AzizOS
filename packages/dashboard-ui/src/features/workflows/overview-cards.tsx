/**
 * Les deux cartes « workflows » de la Vue d'ensemble (plan lot 4, point 2).
 *
 * THEY ANSWER THE TWO QUESTIONS SOMEBODY OPENS THE DASHBOARD WITH: what is
 * the fleet about to do on its own, and what is it waiting on ME for. Both
 * link straight through — a card that says "3 runs en attente" without a way
 * to reach them is a notification, not a dashboard.
 *
 * BOTH DISAPPEAR WHEN THERE IS NOTHING TO SAY. An installation with no
 * workflows, or a server that predates lot 4, gets no empty box on its
 * overview: this page is a fixed-height summary, and a permanently empty card
 * is a permanently wasted row.
 */
import { Link } from 'react-router-dom';
import { CalendarClock, UserCheck } from 'lucide-react';

import { Badge } from '@/components/ui/badge';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { useWorkflowRuns, useWorkflowUpcoming } from '@/api/queries';
import { relativeAgo } from '@/lib/format';
import { cronText } from '@/lib/format';
import { instantText, relativeUntil } from './labels';

/** How many rows each card shows before it stops being a summary. */
const MAX_ROWS = 6;

/** « Prochains passages (7 j) ». */
export function UpcomingRunsCard(): JSX.Element | null {
  const query = useWorkflowUpcoming(168);
  const upcoming = query.data ?? [];
  if (query.isLoading || query.error !== null || upcoming.length === 0) return null;

  return (
    <Card data-testid="workflow-upcoming-card">
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <CalendarClock className="h-4 w-4" aria-hidden="true" />
          Prochains passages (7 jours)
        </CardTitle>
        <CardDescription>
          Ce que la flotte lancera d’elle-même. Les workflows désactivés n’y figurent pas.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <ul className="space-y-2">
          {upcoming.slice(0, MAX_ROWS).map((entry, index) => (
            <li key={index} className="flex flex-wrap items-baseline justify-between gap-2 text-sm">
              <Link
                to={`/workflows/${encodeURIComponent(entry.workflow)}`}
                className="font-medium underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                {entry.workflow}
              </Link>
              <span className="text-xs text-muted-foreground" title={cronText(entry.cron)}>
                <span title={instantText(entry.at)}>{relativeUntil(entry.at)}</span>
              </span>
            </li>
          ))}
        </ul>
        {upcoming.length > MAX_ROWS ? (
          <p className="mt-2 text-xs text-muted-foreground">
            et {upcoming.length - MAX_ROWS} autre(s) —{' '}
            <Link to="/workflows" className="underline underline-offset-2">
              tout voir
            </Link>
          </p>
        ) : null}
      </CardContent>
    </Card>
  );
}

/**
 * « Runs en attente d'un humain ».
 *
 * The list is the runs whose status is `waiting`, which is what the engine
 * sets a run to while an `approval` step (or any other third party) holds it.
 * It is deliberately the RUN's status and not a count of pending approvals:
 * a run can be waiting on an agent's rate limit too, and « pourquoi ce
 * rapport n'est-il pas parti ? » is the same question either way.
 */
export function WaitingRunsCard(): JSX.Element | null {
  const query = useWorkflowRuns({ name: '', status: 'waiting', since: '', limit: 20 });
  const runs = query.data?.runs ?? [];
  if (query.isLoading || query.error !== null || runs.length === 0) return null;

  return (
    <Card data-testid="workflow-waiting-card">
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <UserCheck className="h-4 w-4" aria-hidden="true" />
          Runs en attente d’un humain
          <Badge variant="warn">{runs.length}</Badge>
        </CardTitle>
        <CardDescription>
          Ces workflows sont arrêtés tant qu’une décision n’est pas prise.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <ul className="space-y-2">
          {runs.slice(0, MAX_ROWS).map((run) => (
            <li
              key={run.id}
              className="flex flex-wrap items-baseline justify-between gap-2 text-sm"
            >
              <Link
                to={`/workflows/runs/${encodeURIComponent(run.id)}`}
                className="font-medium underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                {run.workflow}
              </Link>
              <span className="text-xs text-muted-foreground">{relativeAgo(run.createdAt)}</span>
            </li>
          ))}
        </ul>
      </CardContent>
    </Card>
  );
}
