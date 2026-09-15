/**
 * The supervisor's last events, as a vertical timeline.
 *
 * A timeline rather than a table because these events are a NARRATIVE — a
 * host died, was restarted, died again — and the rail plus a coloured dot per
 * family makes that sequence readable at a glance in a way rows do not.
 *
 * Each entry goes through the shared `EventDetail`, so the line an operator
 * reads is plain French (`describeEvent`) and the exact `{ … }` payload stays
 * behind its own toggle. A curly brace never reaches the always-visible line.
 */
import { Badge } from '@/components/ui/badge';
import { EventDetail } from '@/components/event-detail';
import { EVENT_FAMILY_LABELS, eventFamily, eventSeverity } from '@/lib/event-family';
import { relativeAgo } from '@/lib/format';
import { cn } from '@/lib/utils';
import type { WatchEventView } from '@/api/types';

const DOT_COLORS = {
  ok: 'bg-ok',
  warn: 'bg-warn',
  fail: 'bg-destructive',
} as const;

export function WatchTimeline({ events }: { events: WatchEventView[] }): JSX.Element {
  return (
    <ol className="relative space-y-5 border-l pl-6">
      {events.map((event) => (
        <li key={event.seq} className="relative">
          <span
            aria-hidden="true"
            className={cn(
              'absolute -left-[1.9rem] top-1.5 h-2.5 w-2.5 rounded-full ring-4 ring-background',
              DOT_COLORS[eventSeverity(event.type)],
            )}
          />
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-mono text-xs text-muted-foreground">{event.type}</span>
            <Badge variant="outline" className="font-normal">
              {EVENT_FAMILY_LABELS[eventFamily(event.type)]}
            </Badge>
            <span className="text-xs font-medium">{event.agent}</span>
            <span className="ml-auto text-xs text-muted-foreground" title={event.ts}>
              {relativeAgo(event.ts)}
            </span>
          </div>
          <div className="mt-1">
            <EventDetail type={event.type} data={event.detail} />
          </div>
        </li>
      ))}
    </ol>
  );
}
