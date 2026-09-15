/**
 * `#/workflows/<name>` — un workflow, sous ses cinq angles.
 *
 * THE TAB LIVES IN THE URL (`#/workflows/<name>/versions`), exactly as the
 * agent page does it: an operator sharing "look at the diff" must be able to
 * paste a link, and a reload must not silently send them back to the first
 * tab.
 *
 * A DEFINITION THAT NO LONGER VALIDATES IS STILL EDITABLE. The server serves
 * the bytes even when it cannot parse them (`getWorkflowDefinition`), so the
 * YAML tab and the Versions tab keep working and the three tabs that need a
 * parse say why they cannot render instead of disappearing — a broken
 * workflow with no way to fix it from the dashboard would be the one case the
 * editor exists for.
 */
import { Link, useNavigate, useParams } from 'react-router-dom';
import { ArrowLeft, CirclePlay } from 'lucide-react';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { ErrorState, LoadingRows } from '@/components/states';
import { useRunWorkflow } from '@/api/mutations';
import { useWorkflow, useWorkflows } from '@/api/queries';
import { usdText } from '@/lib/format';
import { Mutating } from '@/features/shell/session';
import { DefinitionTab } from './definition-tab';
import { isMissingRoute, UnavailableCard } from './common';
import { RunsTable } from './runs-table';
import { VersionsTab } from './versions-tab';
import { WorkflowDag } from './dag';
import { YamlTab } from './yaml-tab';
import { relativeUntil } from './labels';

const TABS = [
  { value: 'definition', label: 'Définition' },
  { value: 'yaml', label: 'YAML' },
  { value: 'versions', label: 'Versions' },
  { value: 'runs', label: 'Runs' },
  { value: 'apercu', label: 'Aperçu' },
] as const;

/** Shown in the three tabs that need a parsed definition, when there is none. */
function InvalidNotice(): JSX.Element {
  return (
    <Card>
      <CardContent className="py-6 text-sm">
        <p className="font-medium">Cette définition ne se lit pas.</p>
        <p className="text-muted-foreground">
          Ouvrez l’onglet YAML : les erreurs y sont listées avec leur emplacement exact, et la
          définition reste modifiable.
        </p>
      </CardContent>
    </Card>
  );
}

export function WorkflowDetail(): JSX.Element {
  const { name = '', tab } = useParams<{ name: string; tab?: string }>();
  const navigate = useNavigate();
  const query = useWorkflow(name);
  // The list already carries `enabled` and the next passage; reusing it here
  // means the header is right the moment the page opens, from the cache the
  // list populated, instead of after a second round-trip.
  const summary = useWorkflows().data?.find((entry) => entry.name === name);
  const run = useRunWorkflow();

  const active = TABS.some((entry) => entry.value === tab) ? (tab ?? 'definition') : 'definition';

  if (query.isLoading) return <LoadingRows rows={6} />;
  if (query.error !== null) {
    return isMissingRoute(query.error) ? (
      <UnavailableCard what="Le détail d’un workflow" />
    ) : (
      <ErrorState error={query.error} label={`Impossible de lire « ${name} »`} />
    );
  }

  const definition = query.data;
  if (definition === undefined) return <LoadingRows rows={6} />;
  const parsed = definition.validation.parsed;
  const enabled = parsed?.enabled ?? summary?.enabled ?? false;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <Button asChild type="button" variant="ghost" size="sm">
          <Link to="/workflows">
            <ArrowLeft className="mr-1.5 h-4 w-4" aria-hidden="true" />
            Tous les workflows
          </Link>
        </Button>
        <h2 className="text-lg font-semibold">{name}</h2>
        <Badge variant={enabled ? 'ok' : 'outline'}>{enabled ? 'activé' : 'désactivé'}</Badge>
        {parsed === undefined ? (
          <Badge variant="destructive">définition illisible</Badge>
        ) : (
          <>
            <Badge variant="outline">version {parsed.version}</Badge>
            <span className="text-sm text-muted-foreground">
              plafond {usdText(parsed.budgetUsd)}
            </span>
          </>
        )}
        {summary?.nextRunAt != null && enabled ? (
          <span
            className="text-sm text-muted-foreground"
            title={new Date(summary.nextRunAt).toLocaleString()}
          >
            prochain passage {relativeUntil(summary.nextRunAt)}
          </span>
        ) : null}
        <div className="ml-auto">
          <Mutating>
            <Button
              type="button"
              size="sm"
              variant="outline"
              data-testid="workflow-detail-run"
              disabled={run.isPending}
              onClick={() => {
                run.mutate(
                  { name },
                  {
                    onSuccess: (result) => {
                      if (result.runId !== undefined) {
                        void navigate(`/workflows/runs/${encodeURIComponent(result.runId)}`);
                      }
                    },
                  },
                );
              }}
            >
              <CirclePlay className="mr-1.5 h-4 w-4" aria-hidden="true" />
              Lancer
            </Button>
          </Mutating>
        </div>
      </div>

      {parsed === undefined ? null : (
        <p className="text-sm text-muted-foreground">{parsed.description}</p>
      )}

      <Tabs
        value={active}
        onValueChange={(next) => {
          void navigate(`/workflows/${encodeURIComponent(name)}/${next}`);
        }}
      >
        <TabsList className="max-w-full justify-start overflow-x-auto">
          {TABS.map((entry) => (
            <TabsTrigger key={entry.value} value={entry.value}>
              {entry.label}
            </TabsTrigger>
          ))}
        </TabsList>

        <TabsContent value="definition" className="mt-4">
          {parsed === undefined ? <InvalidNotice /> : <DefinitionTab parsed={parsed} />}
        </TabsContent>
        <TabsContent value="yaml" className="mt-4">
          <YamlTab name={name} yaml={definition.yaml} enabled={enabled} />
        </TabsContent>
        <TabsContent value="versions" className="mt-4">
          <VersionsTab name={name} />
        </TabsContent>
        <TabsContent value="runs" className="mt-4">
          <RunsTable workflow={name} showWorkflow={false} />
        </TabsContent>
        <TabsContent value="apercu" className="mt-4">
          <Card>
            <CardContent className="pt-6">
              {parsed === undefined ? (
                <InvalidNotice />
              ) : (
                <WorkflowDag
                  nodes={parsed.steps.map((step) => ({
                    id: step.id,
                    type: step.type,
                    agent: step.agent,
                    needs: step.needs,
                  }))}
                />
              )}
            </CardContent>
          </Card>
        </TabsContent>
      </Tabs>
    </div>
  );
}
