import { AgentWorkload } from '@/features/overview/agent-workload';
import { ClaudeCard } from '@/features/overview/claude-card';
import { FleetHealth } from '@/features/overview/fleet-health';
import { OverviewKpis } from '@/features/overview/kpis';
import { OpenPullRequestsCard } from '@/features/overview/open-prs';
import { RecentEvents } from '@/features/overview/recent-events';
import { SetupChecklist } from '@/features/overview/setup-checklist';
import { WeeklyReportCard } from '@/features/overview/weekly-report';
import { DescribeWorkflowCard } from '@/features/workflows/draft-card';
import { UpcomingRunsCard, WaitingRunsCard } from '@/features/workflows/overview-cards';

export function OverviewPage(): JSX.Element {
  return (
    <div className="space-y-4">
      <SetupChecklist />
      <OverviewKpis />
      <div className="grid gap-4 lg:grid-cols-3">
        <div className="space-y-4 lg:col-span-1">
          <ClaudeCard />
          <AgentWorkload />
        </div>
        <div className="lg:col-span-2">
          <RecentEvents />
        </div>
      </div>
      {/* Both render nothing at all when there is no workflow, no upcoming
          passage, or no run waiting — so an installation that does not use
          workflows keeps exactly the overview it had. */}
      <div className="grid gap-4 lg:grid-cols-2">
        <UpcomingRunsCard />
        <WaitingRunsCard />
      </div>
      {/* « Décrire un workflow » : la seule carte de cette page qui CRÉE
          quelque chose. Elle est cachée pour un `viewer`, et n'enregistre
          jamais d'elle-même. */}
      {/* Lot « Tâches ++ » §4 : une LECTURE de la semaine, plus le bouton qui
          lance le workflow (approbation humaine comprise) au lieu d'envoyer
          un mail directement. */}
      <WeeklyReportCard />
      <DescribeWorkflowCard />
      <OpenPullRequestsCard />
      <FleetHealth />
    </div>
  );
}
