/** Approbations — the decisions agents are blocked on, and every past one. */
import { ApprovalsHistory } from '@/features/approvals/approvals-history';
import { PendingApprovals } from '@/features/approvals/pending-approvals';

export function ApprovalsPage(): JSX.Element {
  return (
    <div className="space-y-4">
      <section aria-labelledby="approvals-pending-heading" className="space-y-3">
        <h2 id="approvals-pending-heading" className="text-lg font-semibold">
          En attente
        </h2>
        <PendingApprovals />
      </section>
      <ApprovalsHistory />
    </div>
  );
}
