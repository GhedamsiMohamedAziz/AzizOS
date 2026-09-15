/** Supervision — le superviseur, les journaux bruts et les évaluations. */
import { EvalsCard } from '@/features/supervision/evals-card';
import { JournalCard } from '@/features/supervision/journal-card';
import { SupervisorCard } from '@/features/supervision/supervisor-card';

export function SupervisionPage(): JSX.Element {
  return (
    <div className="space-y-4">
      <SupervisorCard />
      <JournalCard />
      <EvalsCard />
    </div>
  );
}
