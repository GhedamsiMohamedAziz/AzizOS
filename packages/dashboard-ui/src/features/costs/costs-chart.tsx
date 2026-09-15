/**
 * Stacked bars: one bar per day, one band per agent — hand-written SVG.
 *
 * NO CHART LIBRARY, deliberately. The dashboard is sovereign and offline (no
 * CDN, no remote asset), and this is one geometry: N days across, a stack of
 * agent spends up. A charting dependency would add hundreds of kilobytes to a
 * bundle served from 127.0.0.1 for a shape that is forty lines of arithmetic.
 *
 * RESPONSIVE BY MEASUREMENT, not by `preserveAspectRatio="none"`. The legacy
 * page stretched a fixed 900-wide viewBox to fill its card, which distorts
 * every glyph in it. Here the container's real pixel width is measured with a
 * `ResizeObserver` and the SVG is laid out at that size, so text stays at its
 * true proportions at any width.
 *
 * ACCESSIBILITY: the SVG is `role="img"` with a summary label, every band
 * carries a `<title>` (native tooltip), and the same numbers are available as
 * real text in the "Détail" table below — the chart is never the only way to
 * read the data.
 */
import { useEffect, useRef, useState } from 'react';

import { avatarColor } from '@/lib/avatar';
import type { CostsApiResponse } from '@/api/types';

/** Fallback width for the very first paint, before the observer reports. */
const INITIAL_WIDTH = 720;
const MIN_WIDTH = 320;

const HEIGHT = 260;
const PAD_TOP = 14;
const PAD_LEFT = 52;
const PAD_RIGHT = 12;
const AXIS_HEIGHT = 30;
const PLOT_HEIGHT = HEIGHT - PAD_TOP - AXIS_HEIGHT;
const Y_STEPS = 4;

/** The element's current content width in CSS pixels, kept in sync live. */
function useMeasuredWidth(): [React.RefObject<HTMLDivElement>, number] {
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(INITIAL_WIDTH);

  useEffect(() => {
    const node = ref.current;
    if (node === null) return;
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (entry !== undefined) setWidth(Math.max(MIN_WIDTH, entry.contentRect.width));
    });
    observer.observe(node);
    setWidth(Math.max(MIN_WIDTH, node.clientWidth));
    return () => {
      observer.disconnect();
    };
  }, []);

  return [ref, width];
}

interface ChartModel {
  days: string[];
  agents: string[];
  /** `spend.get(day)?.get(agent)` — absent means the agent spent nothing that day. */
  spend: Map<string, Map<string, number>>;
  maxTotal: number;
}

function buildModel(totals: CostsApiResponse['totals']): ChartModel {
  const spend = new Map<string, Map<string, number>>();
  const agentSet = new Set<string>();
  for (const row of totals) {
    agentSet.add(row.agent);
    const byAgent = spend.get(row.day) ?? new Map<string, number>();
    byAgent.set(row.agent, (byAgent.get(row.agent) ?? 0) + row.usd);
    spend.set(row.day, byAgent);
  }
  const days = [...spend.keys()].sort();
  const agents = [...agentSet].sort();
  let maxTotal = 0;
  for (const byAgent of spend.values()) {
    let sum = 0;
    for (const value of byAgent.values()) sum += value;
    if (sum > maxTotal) maxTotal = sum;
  }
  return { days, agents, spend, maxTotal: maxTotal > 0 ? maxTotal : 1 };
}

export function CostsChart({ totals }: { totals: CostsApiResponse['totals'] }): JSX.Element {
  const [ref, width] = useMeasuredWidth();
  const model = buildModel(totals);

  const plotWidth = Math.max(40, width - PAD_LEFT - PAD_RIGHT);
  const slot = plotWidth / Math.max(1, model.days.length);
  const gap = Math.min(24, slot * 0.3);
  const barWidth = Math.max(3, slot - gap);

  return (
    <div ref={ref} className="w-full">
      <svg
        width={width}
        height={HEIGHT}
        viewBox={`0 0 ${String(width)} ${String(HEIGHT)}`}
        role="img"
        aria-label={`Dépense par jour et par agent sur ${String(model.days.length)} jour(s)`}
        className="max-w-full"
      >
        {Array.from({ length: Y_STEPS + 1 }, (_, step) => {
          const y = PAD_TOP + PLOT_HEIGHT - (PLOT_HEIGHT * step) / Y_STEPS;
          const value = (model.maxTotal * step) / Y_STEPS;
          return (
            <g key={step}>
              <line
                x1={PAD_LEFT - 6}
                y1={y}
                x2={width - PAD_RIGHT}
                y2={y}
                stroke="hsl(var(--border))"
                strokeWidth={1}
              />
              <text
                x={PAD_LEFT - 10}
                y={y + 4}
                textAnchor="end"
                fontSize={11}
                fill="hsl(var(--muted-foreground))"
              >
                {value.toFixed(value < 10 ? 2 : 0)} $
              </text>
            </g>
          );
        })}

        {model.days.map((day, index) => {
          const x = PAD_LEFT + gap / 2 + index * slot;
          const byAgent = model.spend.get(day);
          let stacked = 0;
          return (
            <g key={day}>
              {model.agents.map((agent) => {
                const value = byAgent?.get(agent) ?? 0;
                if (value <= 0) return null;
                const barHeight = (value / model.maxTotal) * PLOT_HEIGHT;
                const y = PAD_TOP + PLOT_HEIGHT - stacked - barHeight;
                stacked += barHeight;
                return (
                  <rect
                    key={agent}
                    x={x}
                    y={y}
                    width={barWidth}
                    height={Math.max(1, barHeight)}
                    rx={3}
                    fill={avatarColor(agent)}
                  >
                    <title>{`${agent} · ${day} : ${value.toFixed(2)} $`}</title>
                  </rect>
                );
              })}
              <text
                x={x + barWidth / 2}
                y={PAD_TOP + PLOT_HEIGHT + 16}
                textAnchor="middle"
                fontSize={11}
                fill="hsl(var(--muted-foreground))"
              >
                {day.slice(5)}
              </text>
            </g>
          );
        })}
      </svg>

      <ul className="mt-3 flex flex-wrap gap-x-4 gap-y-1.5 text-xs text-muted-foreground">
        {model.agents.map((agent) => (
          <li key={agent} className="flex items-center gap-1.5">
            <span
              aria-hidden="true"
              className="h-2.5 w-2.5 rounded-sm"
              style={{ backgroundColor: avatarColor(agent) }}
            />
            {agent}
          </li>
        ))}
      </ul>
    </div>
  );
}
