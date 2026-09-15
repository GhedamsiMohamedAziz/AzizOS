/**
 * The step graph, drawn as an SVG by hand.
 *
 * NO GRAPH LIBRARY, deliberately. `stack.lock.json` pins this product's whole
 * dependency surface, and a workflow's DAG is a handful of nodes laid out in
 * topological columns with straight-ish edges between them — the layout below
 * is forty lines. A graph library would be a megabyte of bundle, a new
 * transitive tree to audit, and a second styling system to keep in step with
 * the theme, in exchange for a feature (drag, zoom, minimap) nobody asked for
 * on a graph of eight boxes.
 *
 * ONE COMPONENT, TWO USES. The definition tab draws it with no statuses (the
 * shape of the workflow) and the run view draws the same graph coloured by
 * each step's state. Two components would have drifted the moment the DAG
 * needed a new node type, and an operator comparing "what it does" with "what
 * it did" would have been comparing two different pictures.
 *
 * IT SCROLLS INSIDE ITS OWN BOX. The `<svg>` keeps its intrinsic width and
 * the wrapper is `overflow-x-auto`, so a wide graph never widens the page —
 * the 390 px viewport is the one this had to survive.
 */
import { useMemo } from 'react';

import { cn } from '@/lib/utils';
import {
  STEP_STATUS_KIND,
  STEP_STATUS_LABELS,
  STEP_STATUS_NODE_CLASS,
  STEP_TYPE_LABELS,
} from './labels';

/** One box of the graph. `status` absent means "this is a definition, not a run". */
export interface DagNode {
  id: string;
  type: string;
  agent?: string | null;
  needs: string[];
  status?: string;
}

const NODE_W = 176;
const NODE_H = 60;
const GAP_X = 56;
const GAP_Y = 16;
const PAD = 12;

interface Placed extends DagNode {
  x: number;
  y: number;
}

/**
 * Longest-path levelling: a node sits one column right of its deepest
 * dependency.
 *
 * Longest path, not shortest: a step that waits on both `a` (level 0) and `b`
 * (level 3) runs after BOTH, so drawing it at level 1 would put an edge
 * pointing backwards. The definition is a validated DAG (`validate.ts`
 * refuses cycles), but this still guards against one — a run whose YAML
 * changed underneath it can present edges the current definition never had.
 */
function place(nodes: readonly DagNode[]): { placed: Placed[]; width: number; height: number } {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const level = new Map<string, number>();

  const resolve = (id: string, seen: Set<string>): number => {
    const cached = level.get(id);
    if (cached !== undefined) return cached;
    // A cycle (only reachable on a stale definition) stops here rather than
    // recursing forever: the node lands in column 0 and the graph still draws.
    if (seen.has(id)) return 0;
    const node = byId.get(id);
    if (node === undefined) return 0;
    seen.add(id);
    let depth = 0;
    for (const need of node.needs) {
      if (byId.has(need)) depth = Math.max(depth, resolve(need, seen) + 1);
    }
    seen.delete(id);
    level.set(id, depth);
    return depth;
  };

  const columns = new Map<number, DagNode[]>();
  for (const node of nodes) {
    const depth = resolve(node.id, new Set());
    const column = columns.get(depth) ?? [];
    column.push(node);
    columns.set(depth, column);
  }

  const placed: Placed[] = [];
  const depths = [...columns.keys()].sort((a, b) => a - b);
  const tallest = Math.max(1, ...depths.map((depth) => (columns.get(depth) ?? []).length));
  for (const depth of depths) {
    const column = columns.get(depth) ?? [];
    // Each column is centred against the tallest one, so a two-node column
    // next to a five-node one reads as a fork rather than as a top-aligned
    // list with a hole under it.
    const offset = ((tallest - column.length) * (NODE_H + GAP_Y)) / 2;
    column.forEach((node, index) => {
      placed.push({
        ...node,
        x: PAD + depth * (NODE_W + GAP_X),
        y: PAD + offset + index * (NODE_H + GAP_Y),
      });
    });
  }

  return {
    placed,
    width: PAD * 2 + Math.max(1, depths.length) * NODE_W + Math.max(0, depths.length - 1) * GAP_X,
    height: PAD * 2 + tallest * NODE_H + Math.max(0, tallest - 1) * GAP_Y,
  };
}

/** A cubic curve from one node's right edge to another's left edge. */
function edgePath(from: Placed, to: Placed): string {
  const x1 = from.x + NODE_W;
  const y1 = from.y + NODE_H / 2;
  const x2 = to.x;
  const y2 = to.y + NODE_H / 2;
  const bend = Math.max(24, (x2 - x1) / 2);
  return `M ${String(x1)} ${String(y1)} C ${String(x1 + bend)} ${String(y1)}, ${String(x2 - bend)} ${String(y2)}, ${String(x2)} ${String(y2)}`;
}

/** Truncate a label to fit a node box — SVG text does not wrap or ellipsize. */
function fit(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

export function WorkflowDag({
  nodes,
  selected,
  onSelect,
  emptyMessage = 'Aucune étape à afficher.',
}: {
  nodes: readonly DagNode[];
  selected?: string | null;
  onSelect?: (id: string) => void;
  emptyMessage?: string;
}): JSX.Element {
  const { placed, width, height } = useMemo(() => place(nodes), [nodes]);
  const byId = useMemo(() => new Map(placed.map((node) => [node.id, node])), [placed]);

  if (placed.length === 0) {
    return <p className="py-6 text-center text-sm text-muted-foreground">{emptyMessage}</p>;
  }

  const interactive = onSelect !== undefined;

  return (
    <div className="overflow-x-auto" data-testid="workflow-dag">
      <svg
        width={width}
        height={height}
        viewBox={`0 0 ${String(width)} ${String(height)}`}
        role="group"
        aria-label={`Graphe des étapes — ${String(placed.length)} étape(s)`}
        className="max-w-none"
      >
        <g>
          {placed.flatMap((node) =>
            node.needs
              .map((need) => byId.get(need))
              .filter((from): from is Placed => from !== undefined)
              .map((from) => (
                <path
                  key={`${from.id}->${node.id}`}
                  d={edgePath(from, node)}
                  className="fill-none stroke-border"
                  strokeWidth={1.5}
                  aria-hidden="true"
                />
              )),
          )}
        </g>
        {placed.map((node) => {
          const status = node.status;
          const nodeClass =
            status === undefined
              ? 'fill-card stroke-border'
              : (STEP_STATUS_NODE_CLASS[status] ?? 'fill-muted stroke-border');
          const typeLabel = STEP_TYPE_LABELS[node.type] ?? node.type;
          const statusLabel = status === undefined ? '' : (STEP_STATUS_LABELS[status] ?? status);
          const label =
            status === undefined
              ? `étape ${node.id} (${typeLabel})`
              : `étape ${node.id} (${typeLabel}) — ${statusLabel}`;
          return (
            <g
              key={node.id}
              transform={`translate(${String(node.x)}, ${String(node.y)})`}
              {...(interactive
                ? {
                    role: 'button',
                    tabIndex: 0,
                    'aria-label': `${label}. Ouvrir le détail.`,
                    'data-testid': 'workflow-dag-node',
                    'data-step': node.id,
                    className: 'cursor-pointer focus:outline-none',
                    onClick: () => {
                      onSelect(node.id);
                    },
                    onKeyDown: (event: React.KeyboardEvent<SVGGElement>) => {
                      if (event.key === 'Enter' || event.key === ' ') {
                        event.preventDefault();
                        onSelect(node.id);
                      }
                    },
                  }
                : { role: 'img', 'aria-label': label, 'data-testid': 'workflow-dag-node' })}
            >
              <rect
                width={NODE_W}
                height={NODE_H}
                rx={8}
                className={cn(nodeClass, selected === node.id && 'stroke-primary')}
                strokeWidth={selected === node.id ? 2.5 : 1.5}
              />
              <text x={10} y={21} className="fill-foreground text-[12px] font-medium">
                {fit(node.id, 22)}
              </text>
              <text x={10} y={37} className="fill-muted-foreground text-[10px]">
                {fit(
                  node.agent === undefined || node.agent === null
                    ? typeLabel
                    : `${typeLabel} · ${node.agent}`,
                  28,
                )}
              </text>
              {statusLabel === '' ? null : (
                <text
                  x={10}
                  y={51}
                  className={cn(
                    'text-[10px] font-medium',
                    STEP_STATUS_KIND[status ?? ''] === 'fail'
                      ? 'fill-destructive'
                      : 'fill-muted-foreground',
                  )}
                >
                  {fit(statusLabel, 28)}
                </text>
              )}
            </g>
          );
        })}
      </svg>
    </div>
  );
}
