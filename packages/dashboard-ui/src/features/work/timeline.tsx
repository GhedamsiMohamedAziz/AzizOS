/**
 * The per-project timeline (lot « Tâches ++ » §3): one bar per task, from its
 * creation to its deadline (or to the day it was finished), coloured by
 * status, with an arrow for every dependency and a marker on today.
 *
 * HAND-ROLLED SVG, no charting library. What is drawn here is a horizontal bar
 * per row on a time axis — a linear mapping from a timestamp to an x, plus
 * rectangles and two polylines. A charting dependency would be several hundred
 * kilobytes for a projection this file states in four lines
 * ({@link buildScale}), and the lot adds no dependency by design.
 *
 * The zoom is « semaine » / « mois », meaning the WIDTH of a day, not a
 * viewport: the axis always spans the data (plus today), and the two settings
 * decide how much horizontal room a day gets, so a month view is the same
 * picture compressed rather than a different query.
 *
 * The bars are BUTTONS. Clicking one opens the task's own sheet, which is the
 * point of a timeline that lives next to a board.
 */
import { useMemo, useState } from 'react';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { EmptyState, QueryState } from '@/components/states';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { useCompanyTimeline } from '@/api/queries';
import { TASK_STATUS_LABELS } from '@/lib/format';
import type { CompanyTimelineApiResponse, CompanyTimelineTask } from '@/api/types';

/** Zoom levels: how many pixels one day is worth. */
const DAY_WIDTH = { week: 28, month: 8 } as const;

export type TimelineZoom = keyof typeof DAY_WIDTH;

/** Row geometry, in SVG user units (= CSS pixels here). */
const ROW_HEIGHT = 26;
const BAR_HEIGHT = 14;
const LABEL_WIDTH = 220;
const AXIS_HEIGHT = 26;
const MIN_BAR_WIDTH = 4;

const MS_PER_DAY = 24 * 60 * 60 * 1000;

/**
 * Fill colour per status, taken from the same semantic buckets the badges use
 * so a bar and a badge never disagree about what "en revue" looks like.
 * `currentColor`-friendly CSS variables, so both themes are covered by the
 * tokens the rest of the dashboard already defines.
 */
const STATUS_FILL: Record<string, string> = {
  backlog: 'var(--muted-foreground)',
  ready: 'var(--ok)',
  in_progress: 'var(--warn)',
  review: 'var(--warn)',
  blocked: 'var(--destructive)',
  done: 'var(--ok)',
  cancelled: 'var(--muted-foreground)',
};

/** Milliseconds -> x, plus the total width. Pure, and the whole projection. */
export interface TimelineScale {
  start: number;
  end: number;
  width: number;
  x: (ms: number) => number;
}

export function buildScale(startMs: number, endMs: number, dayWidth: number): TimelineScale {
  // At least one day of span, so a company whose tasks were all created in the
  // same minute still gets a drawable axis instead of a division by zero.
  const start = startMs;
  const end = Math.max(endMs, startMs + MS_PER_DAY);
  const width = ((end - start) / MS_PER_DAY) * dayWidth;
  return { start, end, width, x: (ms) => ((ms - start) / MS_PER_DAY) * dayWidth };
}

/** The instant a task's bar ends: its end date, its deadline, or "now". */
function barEnd(task: CompanyTimelineTask, now: number): number {
  if (task.endedAt !== null) return new Date(task.endedAt).getTime();
  if (task.dueAt !== null) return Math.max(new Date(task.dueAt).getTime(), now);
  return now;
}

/** Midnight UTC ticks across the span, at most one per `stepDays`. */
function ticks(scale: TimelineScale, stepDays: number): number[] {
  const out: number[] = [];
  const first = Math.ceil(scale.start / MS_PER_DAY) * MS_PER_DAY;
  for (let at = first; at <= scale.end; at += stepDays * MS_PER_DAY) {
    out.push(at);
  }
  return out;
}

function TimelineChart({
  data,
  zoom,
  onOpenTask,
}: {
  data: CompanyTimelineApiResponse;
  zoom: TimelineZoom;
  onOpenTask: (taskId: string) => void;
}): JSX.Element {
  const now = new Date(data.now).getTime();
  const geometry = useMemo(() => {
    const starts = data.tasks.map((task) => new Date(task.createdAt).getTime());
    const ends = data.tasks.map((task) => barEnd(task, now));
    const start = Math.min(now, ...starts);
    const end = Math.max(now, ...ends);
    const scale = buildScale(start, end, DAY_WIDTH[zoom]);
    const rowOf = new Map(data.tasks.map((task, index) => [task.id, index]));
    return { scale, rowOf };
  }, [data.tasks, now, zoom]);

  const { scale, rowOf } = geometry;
  const height = AXIS_HEIGHT + data.tasks.length * ROW_HEIGHT + 8;
  const tickStep = zoom === 'week' ? 1 : 7;

  return (
    <div className="overflow-x-auto">
      <svg
        role="img"
        aria-label={`Timeline de ${String(data.tasks.length)} tâche(s)`}
        width={LABEL_WIDTH + scale.width + 16}
        height={height}
        className="text-foreground"
      >
        {/* Axis: one tick per day (semaine) or per week (mois). */}
        {ticks(scale, tickStep).map((at) => (
          <g key={at}>
            <line
              x1={LABEL_WIDTH + scale.x(at)}
              y1={AXIS_HEIGHT - 6}
              x2={LABEL_WIDTH + scale.x(at)}
              y2={height}
              stroke="var(--border)"
              strokeWidth={1}
            />
            <text
              x={LABEL_WIDTH + scale.x(at) + 2}
              y={12}
              fontSize={10}
              fill="var(--muted-foreground)"
            >
              {new Date(at).toISOString().slice(5, 10)}
            </text>
          </g>
        ))}

        {/* Today. Drawn from the SERVER's clock, not the browser's. */}
        <line
          x1={LABEL_WIDTH + scale.x(now)}
          y1={AXIS_HEIGHT - 10}
          x2={LABEL_WIDTH + scale.x(now)}
          y2={height}
          stroke="var(--destructive)"
          strokeWidth={2}
        />
        <text
          x={LABEL_WIDTH + scale.x(now) + 3}
          y={AXIS_HEIGHT - 12}
          fontSize={10}
          fill="var(--destructive)"
        >
          aujourd’hui
        </text>

        {/* Dependency arrows: from the blocker's right edge to the blocked
            task's left edge. Only edges whose two ends are both drawn arrive
            here (the server filtered the rest), so no arrow points nowhere. */}
        {data.dependencies.map((edge) => {
          const fromRow = rowOf.get(edge.blockedBy);
          const toRow = rowOf.get(edge.taskId);
          if (fromRow === undefined || toRow === undefined) return null;
          const from = data.tasks[fromRow];
          const to = data.tasks[toRow];
          if (from === undefined || to === undefined) return null;
          const x1 = LABEL_WIDTH + scale.x(barEnd(from, now));
          const y1 = AXIS_HEIGHT + fromRow * ROW_HEIGHT + ROW_HEIGHT / 2;
          const x2 = LABEL_WIDTH + scale.x(new Date(to.createdAt).getTime());
          const y2 = AXIS_HEIGHT + toRow * ROW_HEIGHT + ROW_HEIGHT / 2;
          const mid = (x1 + x2) / 2;
          return (
            <polyline
              key={`${edge.blockedBy}->${edge.taskId}`}
              points={`${String(x1)},${String(y1)} ${String(mid)},${String(y1)} ${String(mid)},${String(y2)} ${String(x2)},${String(y2)}`}
              fill="none"
              stroke="var(--muted-foreground)"
              strokeWidth={1}
              strokeDasharray="3 2"
            />
          );
        })}

        {data.tasks.map((task, index) => {
          const y = AXIS_HEIGHT + index * ROW_HEIGHT;
          const x = LABEL_WIDTH + scale.x(new Date(task.createdAt).getTime());
          const width = Math.max(MIN_BAR_WIDTH, LABEL_WIDTH + scale.x(barEnd(task, now)) - x);
          const late =
            task.endedAt === null && task.dueAt !== null && new Date(task.dueAt).getTime() < now;
          return (
            <g key={task.id}>
              <text
                x={0}
                y={y + ROW_HEIGHT / 2 + 4}
                fontSize={11}
                fill="var(--foreground)"
                // The label column is fixed; a long title is clipped rather
                // than pushing the whole chart sideways.
                clipPath="inset(0)"
              >
                {task.title.length > 34 ? `${task.title.slice(0, 33)}…` : task.title}
              </text>
              <rect
                x={x}
                y={y + (ROW_HEIGHT - BAR_HEIGHT) / 2}
                width={width}
                height={BAR_HEIGHT}
                rx={3}
                fill={STATUS_FILL[task.status] ?? 'var(--muted-foreground)'}
                opacity={task.endedAt === null ? 0.9 : 0.45}
                stroke={late ? 'var(--destructive)' : 'none'}
                strokeWidth={late ? 2 : 0}
                onClick={() => {
                  onOpenTask(task.id);
                }}
                style={{ cursor: 'pointer' }}
              >
                <title>
                  {`${task.title} — ${TASK_STATUS_LABELS[task.status] ?? task.status}` +
                    ` — ${task.assignee ?? 'non assignée'}` +
                    (task.dueAt !== null ? ` — échéance ${task.dueAt.slice(0, 10)}` : '')}
                </title>
              </rect>
            </g>
          );
        })}
      </svg>
    </div>
  );
}

/** Every project, plus « toute la company ». */
const ALL_PROJECTS = '__all__';

export function WorkTimeline({
  onOpenTask,
}: {
  onOpenTask: (taskId: string) => void;
}): JSX.Element {
  const [project, setProject] = useState(ALL_PROJECTS);
  const [zoom, setZoom] = useState<TimelineZoom>('week');
  const timeline = useCompanyTimeline(project === ALL_PROJECTS ? '' : project);

  return (
    <Card>
      <CardHeader className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between sm:space-y-0">
        <div>
          <CardTitle>Timeline</CardTitle>
          <CardDescription>
            Une ligne par tâche, de sa création à son échéance ou à sa fin. Les flèches sont les
            dépendances ; le repère rouge est aujourd’hui.
          </CardDescription>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Select value={project} onValueChange={setProject}>
            <SelectTrigger className="w-56" aria-label="Projet">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={ALL_PROJECTS}>toute la company</SelectItem>
              {(timeline.data?.projects ?? []).map((p) => (
                <SelectItem key={p.id} value={p.id}>
                  {p.title}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Button
            type="button"
            size="sm"
            variant={zoom === 'week' ? 'default' : 'outline'}
            onClick={() => {
              setZoom('week');
            }}
          >
            Semaine
          </Button>
          <Button
            type="button"
            size="sm"
            variant={zoom === 'month' ? 'default' : 'outline'}
            onClick={() => {
              setZoom('month');
            }}
          >
            Mois
          </Button>
        </div>
      </CardHeader>
      <CardContent>
        <QueryState
          isLoading={timeline.isLoading}
          error={timeline.error}
          data={timeline.data}
          errorLabel="Impossible de lire la timeline"
          emptyMessage="Aucune donnée."
          rows={6}
        >
          {(data) =>
            !data.available ? (
              <EmptyState message="Indisponible : company.sqlite est absent de $AZIZ_HOME." />
            ) : data.tasks.length === 0 ? (
              <EmptyState message="Aucune tâche sur cette période." />
            ) : (
              <div className="space-y-3">
                <TimelineChart data={data} zoom={zoom} onOpenTask={onOpenTask} />
                <div className="flex flex-wrap gap-2 text-xs">
                  {Object.entries(TASK_STATUS_LABELS).map(([status, label]) => (
                    <Badge key={status} variant="outline" className="font-normal">
                      <span
                        aria-hidden="true"
                        className="mr-1.5 inline-block h-2 w-2 rounded-full"
                        style={{
                          backgroundColor: STATUS_FILL[status] ?? 'var(--muted-foreground)',
                        }}
                      />
                      {label}
                    </Badge>
                  ))}
                </div>
              </div>
            )
          }
        </QueryState>
      </CardContent>
    </Card>
  );
}
