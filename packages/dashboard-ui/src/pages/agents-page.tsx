/**
 * Agents — master/detail.
 *
 * The roster is a `ScrollArea` list; the selected agent fills the rest. The
 * selection and the open tab are both in the URL (`#/agents/:name/:tab`), so
 * an operator can bookmark or share "Leo's policy tab" and a poll-driven
 * re-render never resets what they were looking at.
 */
import { useEffect, useMemo } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';

import { Badge } from '@/components/ui/badge';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { AgentAvatar } from '@/components/agent-avatar';
import { EmptyState, ErrorState, LoadingRows } from '@/components/states';
import { useAgents } from '@/api/queries';
import { AgentActions } from '@/features/agents/agent-actions';
import { ActivityTab } from '@/features/agents/activity-tab';
import { AdvancedTab } from '@/features/agents/advanced-tab';
import { ConfigurationTab } from '@/features/agents/configuration-tab';
import { ConsoleTab } from '@/features/agents/console-tab';
import { NewAgentDialog } from '@/features/agents/new-agent-dialog';
import { AgentOverviewTab } from '@/features/agents/overview-tab';
import { PolicyTab } from '@/features/agents/policy-tab';
import { PromptTab } from '@/features/agents/prompt-tab';
import { cn } from '@/lib/utils';

const TABS = [
  { value: 'apercu', label: 'Aperçu' },
  { value: 'activite', label: 'Activité' },
  { value: 'console', label: 'Console' },
  { value: 'configuration', label: 'Configuration' },
  { value: 'politique', label: 'Politique' },
  { value: 'prompt', label: 'Prompt système' },
  { value: 'avance', label: 'Avancé' },
] as const;

const DEFAULT_TAB = 'apercu';

export function AgentsPage(): JSX.Element {
  const { name, tab } = useParams<{ name?: string; tab?: string }>();
  const navigate = useNavigate();
  const query = useAgents();

  const agents = useMemo(() => query.data ?? [], [query.data]);
  const selected = name !== undefined ? agents.find((a) => a.name === name) : undefined;
  const activeTab = TABS.some((t) => t.value === tab) ? (tab as string) : DEFAULT_TAB;

  // Land on the first agent once the roster arrives, so the detail pane is
  // never an empty column on a fleet that plainly has agents.
  const firstAgent = agents[0]?.name;
  useEffect(() => {
    if (name === undefined && firstAgent !== undefined) {
      navigate(`/agents/${encodeURIComponent(firstAgent)}/${DEFAULT_TAB}`, { replace: true });
    }
  }, [name, firstAgent, navigate]);

  return (
    <div className="grid gap-4 lg:grid-cols-[16rem_minmax(0,1fr)]">
      <Card className="lg:sticky lg:top-[4.5rem] lg:h-[calc(100vh-6rem)]">
        <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-3">
          <CardTitle className="text-sm">Roster</CardTitle>
          <NewAgentDialog />
        </CardHeader>
        <CardContent className="p-0">
          {query.isLoading ? (
            <div className="p-3">
              <LoadingRows rows={5} />
            </div>
          ) : query.error ? (
            <div className="p-3">
              <ErrorState error={query.error} label="Impossible de lire le roster" />
            </div>
          ) : agents.length === 0 ? (
            <EmptyState message="Aucun agent. Créez-en un pour commencer." />
          ) : (
            <ScrollArea className="h-[60vh] lg:h-[calc(100vh-11rem)]">
              <ul className="space-y-1 p-2" aria-label="Liste des agents">
                {agents.map((agent) => {
                  const isActive = agent.name === name;
                  return (
                    <li key={agent.name}>
                      <Link
                        to={`/agents/${encodeURIComponent(agent.name)}/${activeTab}`}
                        aria-current={isActive ? 'true' : undefined}
                        className={cn(
                          'flex items-center gap-2 rounded-md px-3 py-2 text-sm transition-colors',
                          'hover:bg-accent hover:text-accent-foreground',
                          'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                          isActive && 'bg-accent font-medium text-accent-foreground',
                        )}
                      >
                        <AgentAvatar name={agent.name} />
                        <span
                          className={cn(
                            'h-2 w-2 shrink-0 rounded-full',
                            agent.host.alive ? 'bg-ok' : 'bg-muted-foreground',
                          )}
                          aria-hidden="true"
                        />
                        {/* The roster row now carries an avatar and a status
                            dot besides the name, so the NAME needs a hook of
                            its own: a selector that reads the whole row's text
                            would pick up the avatar's fallback initial. */}
                        <span className="min-w-0 flex-1 truncate" data-testid="roster-agent-name">
                          {agent.name}
                        </span>
                        {agent.suspended !== null ? (
                          <Badge variant="warn" className="shrink-0 px-1 text-[10px]">
                            susp.
                          </Badge>
                        ) : null}
                      </Link>
                    </li>
                  );
                })}
              </ul>
            </ScrollArea>
          )}
        </CardContent>
      </Card>

      <div className="min-w-0">
        {selected === undefined ? (
          <Card>
            <CardContent className="pt-6">
              <EmptyState
                message={
                  agents.length === 0
                    ? 'Aucun agent à afficher.'
                    : 'Sélectionnez un agent dans le roster.'
                }
              />
            </CardContent>
          </Card>
        ) : (
          <div className="space-y-4">
            <AgentActions agent={selected} />
            <Tabs
              value={activeTab}
              onValueChange={(next) => {
                navigate(`/agents/${encodeURIComponent(selected.name)}/${next}`);
              }}
            >
              {/*
                The seven tab labels are wider than a 390px viewport. `flex-wrap`
                let them wrap out of the list's fixed h-10 box AND, because the
                list is `inline-flex` (width = content), still pushed the page
                46px wide horizontally. Scrolling the strip keeps every label on
                one row and the page within the viewport.
              */}
              <TabsList className="max-w-full justify-start overflow-x-auto">
                {TABS.map((t) => (
                  <TabsTrigger key={t.value} value={t.value}>
                    {t.label}
                  </TabsTrigger>
                ))}
              </TabsList>
              <TabsContent value="apercu" className="mt-4">
                <AgentOverviewTab agent={selected} />
              </TabsContent>
              <TabsContent value="activite" className="mt-4">
                <ActivityTab agent={selected.name} />
              </TabsContent>
              <TabsContent value="console" className="mt-4">
                <ConsoleTab agent={selected.name} />
              </TabsContent>
              <TabsContent value="configuration" className="mt-4">
                <ConfigurationTab agent={selected.name} />
              </TabsContent>
              <TabsContent value="politique" className="mt-4">
                <PolicyTab agent={selected.name} />
              </TabsContent>
              <TabsContent value="prompt" className="mt-4">
                <PromptTab agent={selected.name} />
              </TabsContent>
              <TabsContent value="avance" className="mt-4">
                <AdvancedTab agent={selected.name} />
              </TabsContent>
            </Tabs>
          </div>
        )}
      </div>
    </div>
  );
}
