/**
 * "Annulés" — a collapsed-by-default section listing every cancelled
 * goal/project/task, each with a Rouvrir button.
 *
 * `GET /api/company` excludes cancelled items by default (they are
 * governance clutter on the live board), so this section asks explicitly via
 * `?include=cancelled` ({@link useCompanyCancelled}) — and only once actually
 * expanded, so a page that never opens it never pays for the extra query.
 */
import { useState } from 'react';

import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
} from '@/components/ui/accordion';
import { Button } from '@/components/ui/button';
import { EmptyState, ErrorState, LoadingRows } from '@/components/states';
import { useReopenGoal, useReopenProject, useReopenTask } from '@/api/mutations';
import { useCompanyCancelled } from '@/api/queries';
import type { CompanyApiResponse } from '@/api/types';
import { Mutating } from '@/features/shell/session';

function CancelledGroup({
  title,
  items,
  onReopen,
  pending,
}: {
  title: string;
  items: Array<{ id: string; title: string }>;
  onReopen: (id: string) => void;
  pending: boolean;
}): JSX.Element | null {
  if (items.length === 0) return null;
  return (
    <section className="space-y-1.5">
      <h4 className="text-xs font-medium text-muted-foreground">{title}</h4>
      <ul className="space-y-1.5">
        {items.map((item) => (
          <li
            key={item.id}
            className="flex items-center justify-between gap-2 rounded-md border p-2 text-sm"
          >
            <span className="min-w-0 flex-1 truncate">{item.title}</span>
            <Mutating>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={pending}
                onClick={() => {
                  onReopen(item.id);
                }}
              >
                Rouvrir
              </Button>
            </Mutating>
          </li>
        ))}
      </ul>
    </section>
  );
}

function CancelledList({ data }: { data: CompanyApiResponse }): JSX.Element {
  const goals = data.goals.filter((g) => g.status === 'cancelled');
  const projects = data.projects.filter((p) => p.status === 'cancelled');
  const tasks = data.tasks.filter((t) => t.status === 'cancelled');

  const reopenGoal = useReopenGoal();
  const reopenProject = useReopenProject();
  const reopenTask = useReopenTask();

  if (goals.length === 0 && projects.length === 0 && tasks.length === 0) {
    return <EmptyState message="Rien d’annulé." />;
  }

  return (
    <div className="space-y-4">
      <CancelledGroup
        title="Objectifs"
        items={goals}
        pending={reopenGoal.isPending}
        onReopen={(id) => {
          reopenGoal.mutate({ id });
        }}
      />
      <CancelledGroup
        title="Projets"
        items={projects}
        pending={reopenProject.isPending}
        onReopen={(id) => {
          reopenProject.mutate({ id });
        }}
      />
      <CancelledGroup
        title="Tâches"
        items={tasks}
        pending={reopenTask.isPending}
        onReopen={(id) => {
          reopenTask.mutate({ id });
        }}
      />
    </div>
  );
}

export function CancelledSection(): JSX.Element {
  const [open, setOpen] = useState(false);
  const query = useCompanyCancelled(open);

  return (
    <Accordion
      type="single"
      collapsible
      value={open ? 'cancelled' : ''}
      onValueChange={(value) => {
        setOpen(value === 'cancelled');
      }}
    >
      <AccordionItem value="cancelled" className="rounded-lg border px-3">
        <AccordionTrigger className="text-sm font-medium">Annulés</AccordionTrigger>
        <AccordionContent>
          {!open ? null : query.isLoading ? (
            <LoadingRows rows={3} />
          ) : query.error ? (
            <ErrorState error={query.error} label="Impossible de lire les éléments annulés" />
          ) : query.data === undefined ? (
            <EmptyState message="Rien d’annulé." />
          ) : (
            <CancelledList data={query.data} />
          )}
        </AccordionContent>
      </AccordionItem>
    </Accordion>
  );
}
