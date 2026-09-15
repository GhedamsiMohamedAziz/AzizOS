/**
 * The four headline numbers: fleet, approbations, dépense du jour, alertes.
 *
 * EACH ONE IS A LINK (lot « P2/P3 » §4). A KPI answers "how many?"; the very
 * next question is always "which ones?", and the answer already exists one
 * page away. Making the whole card the link — rather than adding a discreet
 * arrow — means the target is the size of the thing you just read.
 *
 * The `<Link>` wraps the card and the card keeps its own hover treatment, so
 * a keyboard user gets one focus stop per KPI instead of one per number plus
 * one per label.
 */
import { AlertTriangle, Banknote, ShieldCheck, Users } from 'lucide-react';
import { Link } from 'react-router-dom';

import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import { useAgents, useAlerts, useApprovals, useCosts } from '@/api/queries';
import { usdText } from '@/lib/format';

function Kpi({
  title,
  icon: Icon,
  value,
  hint,
  loading,
  to,
}: {
  title: string;
  icon: typeof Users;
  value: string;
  hint: string;
  loading: boolean;
  /** Where "which ones?" is answered. */
  to: string;
}): JSX.Element {
  return (
    <Link
      to={to}
      data-testid="kpi-link"
      className="rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      <Card className="h-full transition-colors hover:border-primary/40 hover:bg-accent/40">
        <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
          <CardTitle className="text-sm font-medium text-muted-foreground">{title}</CardTitle>
          <Icon className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
        </CardHeader>
        <CardContent>
          {loading ? (
            <Skeleton className="h-8 w-20" />
          ) : (
            <div className="text-2xl font-semibold tabular-nums">{value}</div>
          )}
          <p className="mt-1 text-xs text-muted-foreground">{hint}</p>
        </CardContent>
      </Card>
    </Link>
  );
}

export function OverviewKpis(): JSX.Element {
  const agents = useAgents();
  const approvals = useApprovals();
  const costs = useCosts();
  const alerts = useAlerts(20);

  const total = agents.data?.length ?? 0;
  const alive = (agents.data ?? []).filter((a) => a.host.alive).length;
  const pending = (approvals.data ?? []).reduce((sum, h) => sum + h.pending.length, 0);

  // The day window MUST be the one the budgets endpoint enforces: the fixed
  // UTC calendar day (`startOfUtcDayIso` server-side), which is also the key
  // `/api/costs` groups by (`spend.ts.slice(0, 10)`, an ISO-8601 UTC stamp).
  // Showing the most recent day that merely HAS spend instead made this tile
  // contradict the budgets card on any day the fleet had not spent yet: the
  // KPI reported yesterday's total while "Plafond appliqué" correctly read
  // 0,00 $ for today.
  const today = new Date().toISOString().slice(0, 10);
  const todayUsd = (costs.data?.totals ?? [])
    .filter((t) => t.day === today)
    .reduce((sum, t) => sum + t.usd, 0);

  const criticals = (alerts.data?.events ?? []).filter((e) => e.severity === 'critical').length;

  return (
    <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
      <Kpi
        title="Agents"
        icon={Users}
        loading={agents.isLoading}
        value={`${String(alive)} / ${String(total)}`}
        hint="hôtes vivants sur le roster"
        to="/agents"
      />
      <Kpi
        title="Approbations"
        icon={ShieldCheck}
        loading={approvals.isLoading}
        value={String(pending)}
        hint="en attente d’une décision"
        to="/approvals"
      />
      <Kpi
        title="Dépense"
        icon={Banknote}
        loading={costs.isLoading}
        value={usdText(todayUsd)}
        hint={`journée ${today}`}
        to="/costs"
      />
      <Kpi
        title="Alertes critiques"
        icon={AlertTriangle}
        loading={alerts.isLoading}
        value={String(criticals)}
        hint="sur les 20 dernières alertes"
        to="/system"
      />
    </div>
  );
}
