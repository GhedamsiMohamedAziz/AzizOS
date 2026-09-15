/**
 * "Répartition" — total spend per agent, as horizontal bars.
 *
 * The bars are relative to the BIGGEST spender, not to the grand total: the
 * question this panel answers is "who costs the most", and a share-of-total
 * bar makes every agent look small as soon as there are more than three.
 */
import { avatarColor } from '@/lib/avatar';
import { usdText } from '@/lib/format';
import type { CostsApiResponse } from '@/api/types';

interface AgentSpend {
  agent: string;
  usd: number;
}

function perAgent(totals: CostsApiResponse['totals']): AgentSpend[] {
  const sums = new Map<string, number>();
  for (const row of totals) sums.set(row.agent, (sums.get(row.agent) ?? 0) + row.usd);
  return [...sums.entries()].map(([agent, usd]) => ({ agent, usd })).sort((a, b) => b.usd - a.usd);
}

export function CostsBreakdown({ totals }: { totals: CostsApiResponse['totals'] }): JSX.Element {
  const rows = perAgent(totals);
  const max = rows.reduce((m, row) => Math.max(m, row.usd), 0) || 1;

  return (
    <ul className="space-y-3">
      {rows.map((row) => (
        <li key={row.agent} className="space-y-1">
          <div className="flex items-baseline justify-between gap-2 text-sm">
            <span className="min-w-0 truncate" title={row.agent}>
              {row.agent}
            </span>
            <span className="shrink-0 tabular-nums text-muted-foreground">{usdText(row.usd)}</span>
          </div>
          <div className="h-2 w-full overflow-hidden rounded-full bg-muted">
            <div
              className="h-full rounded-full"
              style={{
                width: `${String(Math.max(2, Math.round((row.usd / max) * 100)))}%`,
                backgroundColor: avatarColor(row.agent),
              }}
            />
          </div>
        </li>
      ))}
    </ul>
  );
}
