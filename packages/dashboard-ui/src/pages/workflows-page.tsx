/**
 * `#/workflows` — la page Workflows.
 *
 * ONE PAGE COMPONENT, THREE VIEWS, chosen from the route params exactly as
 * the Agents page does it: the list, one workflow, one run. They share a
 * lazily-loaded chunk because they share every hook and half their
 * components, and splitting them would download the DAG twice.
 */
import { useParams } from 'react-router-dom';

import { RunDetail } from '@/features/workflows/run-detail';
import { WorkflowDetail } from '@/features/workflows/workflow-detail';
import { WorkflowList } from '@/features/workflows/workflow-list';
import { UpcomingRunsCard, WaitingRunsCard } from '@/features/workflows/overview-cards';

export function WorkflowsPage(): JSX.Element {
  const { name, id } = useParams<{ name?: string; id?: string }>();

  if (id !== undefined) return <RunDetail />;
  if (name !== undefined) return <WorkflowDetail />;

  return (
    <div className="space-y-4">
      <WorkflowList />
      <div className="grid gap-4 lg:grid-cols-2">
        <UpcomingRunsCard />
        <WaitingRunsCard />
      </div>
    </div>
  );
}
