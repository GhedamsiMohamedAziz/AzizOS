/** Avancé — agent.yaml brut, gestionnaire de mémoire (mémoire v2) et état Slack. */
import { Link } from 'react-router-dom';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { EmptyState, QueryState } from '@/components/states';
import { ServerChangedBanner } from '@/components/server-changed-banner';
import { useAgentConfig, useConfigSummary, useConfigSummaryChannels } from '@/api/queries';
import { useSetAgentConfig } from '@/api/mutations';
import { Mutating } from '@/features/shell/session';
import { useServerDraft } from '@/lib/use-server-draft';
import { MemoryCard } from './memory-card';

const sameYaml = (a: string, b: string): boolean => a === b;

function AgentYamlCard({ agent }: { agent: string }): JSX.Element {
  const query = useAgentConfig(agent);
  const setAgentConfig = useSetAgentConfig();

  /**
   * Same rule as the persona editor: the operator's text is never replaced by
   * a poll. See `lib/use-server-draft.ts` — the value is derived during render
   * rather than copied in by an effect, so there is no commit in which this
   * textarea is on screen holding something nobody typed.
   */
  const draft = useServerDraft<string>(agent, query.data?.yaml, sameYaml);
  const yaml = draft.value ?? '';
  const dirty = draft.dirty;

  return (
    <Card>
      <CardHeader>
        <CardTitle>agent.yaml</CardTitle>
        <CardDescription>
          Une configuration invalide est refusée côté serveur et rien n'est écrit.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <QueryState
          isLoading={query.isLoading}
          isPending={query.isPending}
          error={query.error}
          data={query.data}
          errorLabel="Impossible de lire agent.yaml"
          emptyMessage="Aucune configuration disponible."
        >
          {() => (
            <>
              {draft.incoming !== undefined ? (
                <ServerChangedBanner
                  what="Cette configuration"
                  testId="agent-yaml-server-changed"
                  onReload={draft.reload}
                  onKeep={draft.keep}
                />
              ) : null}
              <div className="grid gap-2">
                <Label htmlFor="agent-yaml">agent.yaml</Label>
                <Textarea
                  id="agent-yaml"
                  rows={24}
                  className="font-mono"
                  value={yaml}
                  onChange={(e) => {
                    draft.setValue(e.target.value);
                  }}
                />
              </div>
              <div className="flex gap-2">
                <Mutating>
                  <Button
                    type="button"
                    disabled={!dirty || setAgentConfig.isPending}
                    onClick={() => {
                      setAgentConfig.mutate(
                        { agent, yaml },
                        {
                          onSuccess: () => {
                            draft.markSaved(yaml);
                          },
                        },
                      );
                    }}
                  >
                    Enregistrer
                  </Button>
                </Mutating>
                <Button
                  type="button"
                  variant="ghost"
                  disabled={query.isFetching}
                  onClick={() => {
                    // Explicitly asking for the server's version is the one
                    // case where dropping the draft is the intent.
                    void query.refetch().then(() => {
                      draft.reload();
                    });
                  }}
                >
                  Recharger
                </Button>
              </div>
            </>
          )}
        </QueryState>
      </CardContent>
    </Card>
  );
}

/**
 * Slack, read-only.
 *
 * CHANNEL NAMES (lot « P2/P3 » §4). `agent.yaml` stores channel IDs, which
 * survive a rename but tell a human nothing. `useConfigSummaryChannels` runs
 * ONCE per agent view — never on the ten-second poll — and asks the server to
 * resolve the ids it cannot already name from its 24 h disk cache; every later
 * poll of `useConfigSummary` then reads the names for free. An id the server
 * could not name (no bot token, a private channel the bot is not in, Slack
 * down) is shown as the id, exactly as it always was.
 */
function SlackCard({ agent }: { agent: string }): JSX.Element {
  const query = useConfigSummary(agent);
  // Fire-and-forget: its only job is to warm the server's cache. Its RESULT is
  // read through `query` above, so nothing here depends on it having finished.
  const resolved = useConfigSummaryChannels(agent);

  const names = {
    ...(resolved.data?.slack?.channelNames ?? {}),
    ...(query.data?.slack?.channelNames ?? {}),
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle>Slack</CardTitle>
        <CardDescription>
          Lecture seule ; pour connecter Slack, voir la carte Intégrations de l’onglet{' '}
          <Link
            to={`/agents/${encodeURIComponent(agent)}/configuration`}
            className="font-medium underline underline-offset-2"
            data-testid="slack-configuration-link"
          >
            Configuration
          </Link>
          .
        </CardDescription>
      </CardHeader>
      <CardContent>
        <QueryState
          isLoading={query.isLoading}
          error={query.error}
          data={query.data}
          errorLabel="Impossible de lire l'état Slack"
          emptyMessage="Aucune donnée."
        >
          {(summary) =>
            summary.slack === undefined ? (
              <EmptyState message="Aucune donnée Slack." />
            ) : (
              <div className="space-y-2 text-sm">
                {summary.slack.connected ? (
                  <Badge variant="ok">connecté</Badge>
                ) : (
                  <Badge variant="outline">non connecté</Badge>
                )}
                <div>
                  <p className="text-muted-foreground">Canaux</p>
                  <p data-testid="slack-channels">
                    {summary.slack.channels.length === 0
                      ? '—'
                      : summary.slack.channels
                          .map((id) => (names[id] !== undefined ? `#${names[id]}` : id))
                          .join(', ')}
                  </p>
                </div>
                <div>
                  <p className="text-muted-foreground">Écoute</p>
                  <p>{summary.slack.listen.join(', ') || '—'}</p>
                </div>
              </div>
            )
          }
        </QueryState>
      </CardContent>
    </Card>
  );
}

export function AdvancedTab({ agent }: { agent: string }): JSX.Element {
  return (
    <div className="space-y-4">
      <AgentYamlCard agent={agent} />
      <MemoryCard agent={agent} />
      <SlackCard agent={agent} />
    </div>
  );
}
