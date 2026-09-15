/**
 * Onglet "Aperçu" d'un agent : la carte « en ce moment » en tête (ce que
 * l'agent est en train de faire), puis l'état hôte issu du roster et, si la
 * configuration est valide, une grille de cartes (identité, rôle, Slack,
 * autonomie, limites, pairs).
 *
 * L'ORDRE EST LE PROPOS : la question qu'on se pose en ouvrant la fiche d'un
 * agent est « qu'est-ce qu'il fait, là ? », pas « quel est son fuseau
 * horaire ». La configuration reste dessous, inchangée.
 */
import { Badge } from '@/components/ui/badge';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { ErrorState } from '@/components/states';
import { useConfigSummary } from '@/api/queries';
import { AgentNowCard } from '@/features/agents/now-card';
import { ageText, relativeAgo, usdText } from '@/lib/format';
import type { AgentSummary } from '@/api/types';

function Field({ label, value }: { label: string; value: string }): JSX.Element {
  return (
    <div className="flex items-center justify-between gap-4">
      <span className="text-muted-foreground">{label}</span>
      <span className="truncate text-right">{value}</span>
    </div>
  );
}

function HostCard({ agent }: { agent: AgentSummary }): JSX.Element {
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">État</CardTitle>
      </CardHeader>
      <CardContent className="space-y-2 text-sm">
        <div className="flex items-center justify-between gap-4">
          <span className="text-muted-foreground">Hôte</span>
          {agent.host.alive ? (
            <Badge variant="ok">
              vivant{agent.host.pid !== null ? ` · pid ${String(agent.host.pid)}` : ''}
            </Badge>
          ) : (
            <Badge variant="outline">arrêté</Badge>
          )}
        </div>
        <Field label="Journal" value={ageText(agent.lastJournalEventAgeMs)} />
        <Field label="Battement" value={ageText(agent.heartbeatAgeMs)} />
        {agent.suspended !== null ? (
          <div className="flex items-center justify-between gap-4">
            <span className="text-muted-foreground">Suspension</span>
            <Badge
              variant="warn"
              title={`depuis ${relativeAgo(agent.suspended.since)}, reprise ${relativeAgo(agent.suspended.resumeAt)}`}
            >
              limite d'abonnement
            </Badge>
          </div>
        ) : null}
      </CardContent>
    </Card>
  );
}

export function AgentOverviewTab({ agent }: { agent: AgentSummary }): JSX.Element {
  const query = useConfigSummary(agent.name);

  return (
    <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
      <AgentNowCard agent={agent.name} />

      <HostCard agent={agent} />

      {query.isLoading ? (
        <Card className="sm:col-span-2 xl:col-span-2">
          <CardContent className="pt-6">
            <div className="animate-pulse text-sm text-muted-foreground">Chargement…</div>
          </CardContent>
        </Card>
      ) : query.error ? (
        <div className="sm:col-span-2 xl:col-span-2">
          <ErrorState error={query.error} label="Impossible de lire la configuration" />
        </div>
      ) : query.data === undefined ? null : !query.data.available ? (
        <div className="sm:col-span-2 xl:col-span-2">
          <ErrorState
            error={new Error(query.data.detail ?? query.data.error ?? 'configuration indisponible')}
            label={query.data.error ?? 'Configuration indisponible'}
          />
        </div>
      ) : (
        <>
          {query.data.identity !== undefined ? (
            <Card>
              <CardHeader>
                <CardTitle className="text-base">Identité</CardTitle>
              </CardHeader>
              <CardContent className="space-y-2 text-sm">
                <Field label="Prénom" value={query.data.identity.firstName} />
                <Field label="Nom affiché" value={query.data.identity.displayName} />
                <Field label="E-mail" value={query.data.identity.email} />
                <Field label="Fuseau horaire" value={query.data.identity.timezone} />
                <Field label="Langue" value={query.data.identity.language} />
              </CardContent>
            </Card>
          ) : null}

          {query.data.role !== undefined ||
          query.data.tier !== undefined ||
          query.data.profile !== undefined ? (
            <Card>
              <CardHeader>
                <CardTitle className="text-base">Rôle & profil</CardTitle>
              </CardHeader>
              <CardContent className="space-y-2 text-sm">
                {query.data.role !== undefined ? (
                  <Field label="Rôle" value={query.data.role} />
                ) : null}
                {query.data.tier !== undefined ? (
                  <Field label="Palier" value={query.data.tier} />
                ) : null}
                {query.data.profile !== undefined ? (
                  <Field label="Profil" value={query.data.profile} />
                ) : null}
              </CardContent>
            </Card>
          ) : null}

          {query.data.slack !== undefined ? (
            <Card>
              <CardHeader>
                <CardTitle className="text-base">Slack</CardTitle>
              </CardHeader>
              <CardContent className="space-y-2 text-sm">
                <div className="flex items-center justify-between gap-4">
                  <span className="text-muted-foreground">Connexion</span>
                  {query.data.slack.connected ? (
                    <Badge variant="ok">connecté</Badge>
                  ) : (
                    <Badge variant="outline">déconnecté</Badge>
                  )}
                </div>
                <Field
                  label="Canaux"
                  value={
                    query.data.slack.channels.length > 0
                      ? query.data.slack.channels.join(', ')
                      : '—'
                  }
                />
                <Field
                  label="Écoute"
                  value={
                    query.data.slack.listen.length > 0 ? query.data.slack.listen.join(', ') : '—'
                  }
                />
              </CardContent>
            </Card>
          ) : null}

          {query.data.autonomy !== undefined ? (
            <Card>
              <CardHeader>
                <CardTitle className="text-base">Autonomie</CardTitle>
              </CardHeader>
              <CardContent className="space-y-2 text-sm">
                <Field label="Niveau" value={query.data.autonomy.level} />
                <Field
                  label="Demande uniquement pour"
                  value={
                    query.data.autonomy.askOnlyFor.length > 0
                      ? query.data.autonomy.askOnlyFor.join(', ')
                      : '—'
                  }
                />
              </CardContent>
            </Card>
          ) : null}

          {query.data.limits !== undefined ? (
            <Card>
              <CardHeader>
                <CardTitle className="text-base">Limites</CardTitle>
              </CardHeader>
              <CardContent className="space-y-2 text-sm">
                <Field
                  label="Tours max / tâche"
                  value={String(query.data.limits.maxTurnsPerTask)}
                />
                <Field label="Budget / tâche" value={usdText(query.data.limits.budgets.perTask)} />
                <Field label="Budget / jour" value={usdText(query.data.limits.budgets.perDay)} />
                <Field label="Budget / mois" value={usdText(query.data.limits.budgets.perMonth)} />
              </CardContent>
            </Card>
          ) : null}

          {query.data.peers !== undefined ? (
            <Card>
              <CardHeader>
                <CardTitle className="text-base">Pairs</CardTitle>
              </CardHeader>
              <CardContent className="space-y-2 text-sm">
                {query.data.peers.length === 0 ? (
                  <p className="text-muted-foreground">Aucun pair.</p>
                ) : (
                  <ul className="space-y-1">
                    {query.data.peers.map((p) => (
                      <li key={p.user_id} className="flex items-center justify-between gap-4">
                        <span className="truncate">{p.name}</span>
                        <span className="truncate text-right text-muted-foreground">
                          {p.user_id}
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
              </CardContent>
            </Card>
          ) : null}
        </>
      )}
    </div>
  );
}
