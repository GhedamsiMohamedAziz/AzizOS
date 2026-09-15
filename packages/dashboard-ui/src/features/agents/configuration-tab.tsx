/**
 * Configuration — résumé, compétences, capacités et intégrations d'un agent.
 */
import { useState } from 'react';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { EmptyState, ErrorState, LoadingRows, QueryState } from '@/components/states';
import { useConfigSummary, useIntegrations, useSkillCatalog, useSkills } from '@/api/queries';
import {
  useAcquireSkill,
  useCheckIntegration,
  useConnectGithub,
  useConnectMail,
  useConnectSlack,
  useDisconnectIntegration,
  useRemoveSkill,
  useSetCapabilities,
  useSetTier,
} from '@/api/mutations';
import { TIER_MODELS } from '@/api/types';
import { cronText, relativeAgo, shortId, usdText } from '@/lib/format';
import { Mutating } from '@/features/shell/session';
import { MailSettingsCard, PeersCard } from '@/features/agents/channel-cards';
import type {
  AdminTier,
  AdminCapabilitiesPatch,
  AdminCatalogEntry,
  AdminSkillEntry,
  ConfigSummaryApiResponse,
} from '@/api/types';

function skillStatusBadge(status: AdminSkillEntry['status']): JSX.Element {
  if (status === 'ok') return <Badge variant="ok">ok</Badge>;
  if (status === 'quarantined') return <Badge variant="destructive">quarantaine</Badge>;
  return <Badge variant="destructive">empreinte invalide</Badge>;
}

function SummaryCard({ summary }: { summary: ConfigSummaryApiResponse }): JSX.Element {
  const entries: Array<{ label: string; value: string }> = [];
  if (summary.role !== undefined) entries.push({ label: 'Rôle', value: summary.role });
  if (summary.tier !== undefined) entries.push({ label: 'Palier', value: summary.tier });
  if (summary.profile !== undefined) entries.push({ label: 'Profil', value: summary.profile });
  if (summary.identity !== undefined) {
    entries.push({ label: 'Prénom', value: summary.identity.firstName });
    entries.push({ label: 'Nom affiché', value: summary.identity.displayName });
    entries.push({ label: 'Courriel', value: summary.identity.email });
    entries.push({ label: 'Fuseau horaire', value: summary.identity.timezone });
    entries.push({ label: 'Langue', value: summary.identity.language });
  }
  if (summary.memory !== undefined) {
    entries.push({ label: 'Portées mémoire', value: summary.memory.scopes.join(', ') || '—' });
    entries.push({ label: 'Rétro nocturne', value: cronText(summary.memory.nightlyRetro) });
  }
  if (summary.limits !== undefined) {
    entries.push({
      label: 'Tours max / tâche',
      value: String(summary.limits.maxTurnsPerTask),
    });
    entries.push({
      label: 'Budget / tâche',
      value: usdText(summary.limits.budgets.perTask),
    });
    entries.push({
      label: 'Budget / jour',
      value: usdText(summary.limits.budgets.perDay),
    });
    entries.push({
      label: 'Budget / mois',
      value: usdText(summary.limits.budgets.perMonth),
    });
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Résumé</CardTitle>
      </CardHeader>
      <CardContent>
        {entries.length === 0 ? (
          <EmptyState message="Aucune information de résumé disponible." />
        ) : (
          <dl className="grid gap-x-6 gap-y-2 sm:grid-cols-2">
            {entries.map((entry) => (
              <div key={entry.label} className="flex justify-between gap-2 border-b py-1 text-sm">
                <dt className="text-muted-foreground">{entry.label}</dt>
                <dd className="text-right font-medium">{entry.value}</dd>
              </div>
            ))}
          </dl>
        )}
      </CardContent>
    </Card>
  );
}

function InstallSkillDialog({ agent }: { agent: string }): JSX.Element {
  const [open, setOpen] = useState(false);
  const catalog = useSkillCatalog(open);
  const acquireSkill = useAcquireSkill();

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button type="button" variant="outline" size="sm">
          Installer une compétence
        </Button>
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Installer une compétence</DialogTitle>
          <DialogDescription>Catalogue des compétences disponibles.</DialogDescription>
        </DialogHeader>
        <QueryState
          isLoading={catalog.isLoading}
          error={catalog.error}
          data={catalog.data}
          errorLabel="Impossible de lire le catalogue"
          emptyMessage="Aucune compétence disponible."
          isEmpty={(data) => data.entries.length === 0}
        >
          {(data) => (
            <ul className="max-h-80 space-y-2 overflow-y-auto">
              {data.entries.map((entry: AdminCatalogEntry) => (
                <li
                  key={entry.name}
                  className="flex items-start justify-between gap-3 rounded-md border p-3"
                >
                  <div className="min-w-0">
                    <p className="font-medium">{entry.name}</p>
                    <p className="truncate text-xs text-muted-foreground">{entry.repo}</p>
                    {entry.description !== undefined ? (
                      <p className="mt-1 text-sm text-muted-foreground">{entry.description}</p>
                    ) : null}
                  </div>
                  <Mutating>
                    <Button
                      type="button"
                      size="sm"
                      disabled={acquireSkill.isPending}
                      onClick={() => {
                        acquireSkill.mutate({ agent, name: entry.name });
                      }}
                    >
                      Installer
                    </Button>
                  </Mutating>
                </li>
              ))}
            </ul>
          )}
        </QueryState>
      </DialogContent>
    </Dialog>
  );
}

/** The three tiers, in cost order, for the two selects below. */
const TIER_ORDER: AdminTier[] = ['high', 'standard', 'fast'];

/**
 * The per-agent MODEL choice.
 *
 * Two separate knobs, because the runtime already routes them separately:
 * `tier` is what a real task / autonomy / playbook turn runs at, while
 * `tier_conversation` is what a plain conversation turn runs at (falling back
 * to `standard` when unset) -- so small talk never has to cost what a task
 * costs. Each select writes only its own key: the patch is additive, so
 * changing one never silently rewrites the other.
 *
 * The choice is stored as a tier and resolved to a real Claude model by the
 * host at spawn time, which is why the model name is shown as a consequence
 * of the choice rather than being the thing selected.
 */
function ModelCard({
  agent,
  summary,
}: {
  agent: string;
  summary: ConfigSummaryApiResponse;
}): JSX.Element {
  const setTier = useSetTier();

  const current = TIER_ORDER.includes(summary.tier as AdminTier)
    ? (summary.tier as AdminTier)
    : undefined;
  const currentConversation = TIER_ORDER.includes(summary.tierConversation as AdminTier)
    ? (summary.tierConversation as AdminTier)
    : undefined;

  const renderItems = (): JSX.Element[] =>
    TIER_ORDER.map((tier) => (
      <SelectItem key={tier} value={tier}>
        {TIER_MODELS[tier].label} — {TIER_MODELS[tier].hint}
      </SelectItem>
    ));

  return (
    <Card>
      <CardHeader>
        <CardTitle>Modèle</CardTitle>
        <CardDescription>
          Le modèle Claude sur lequel cet agent tourne. Le choix est enregistré comme un palier dans{' '}
          <code className="font-mono">agent.yaml</code> et résolu en modèle réel au démarrage de
          l’hôte — redéployez l’agent pour l’appliquer.
        </CardDescription>
      </CardHeader>
      <CardContent className="grid gap-4 sm:grid-cols-2">
        <div className="grid gap-2">
          <Label htmlFor="model-tier">Tâches et autonomie</Label>
          <Select
            value={current ?? ''}
            onValueChange={(value) => {
              setTier.mutate({ agent, patch: { tier: value as AdminTier } });
            }}
          >
            <SelectTrigger id="model-tier" aria-label="Modèle pour les tâches et l’autonomie">
              <SelectValue placeholder="palier non défini" />
            </SelectTrigger>
            <SelectContent>{renderItems()}</SelectContent>
          </Select>
          <p className="text-xs text-muted-foreground">
            {current !== undefined
              ? `Modèle : ${TIER_MODELS[current].label}`
              : 'aucun palier enregistré'}
          </p>
        </div>

        <div className="grid gap-2">
          <Label htmlFor="model-tier-conversation">Conversations</Label>
          <Select
            value={currentConversation ?? ''}
            onValueChange={(value) => {
              setTier.mutate({ agent, patch: { tier_conversation: value as AdminTier } });
            }}
          >
            <SelectTrigger id="model-tier-conversation" aria-label="Modèle pour les conversations">
              <SelectValue placeholder="standard (par défaut)" />
            </SelectTrigger>
            <SelectContent>{renderItems()}</SelectContent>
          </Select>
          <p className="text-xs text-muted-foreground">
            {currentConversation !== undefined
              ? `Modèle : ${TIER_MODELS[currentConversation].label}`
              : `Modèle : ${TIER_MODELS.standard.label} (repli quand non défini)`}
          </p>
        </div>
      </CardContent>
    </Card>
  );
}

function SkillsCard({ agent }: { agent: string }): JSX.Element {
  const query = useSkills(agent);
  const removeSkill = useRemoveSkill();

  return (
    <Card>
      <CardHeader className="flex flex-row items-center justify-between space-y-0">
        <div>
          <CardTitle>Compétences</CardTitle>
          {query.data !== undefined ? (
            <CardDescription className="mt-1 text-xs">Verrou des compétences</CardDescription>
          ) : null}
        </div>
        <InstallSkillDialog agent={agent} />
      </CardHeader>
      <CardContent>
        <QueryState
          isLoading={query.isLoading}
          error={query.error}
          data={query.data}
          errorLabel="Impossible de lire les compétences"
          emptyMessage="Aucune compétence installée."
          isEmpty={(data) => data.installed.length === 0}
        >
          {(data) => (
            <div className="overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Nom</TableHead>
                    <TableHead>Dépôt</TableHead>
                    <TableHead>Commit</TableHead>
                    <TableHead>Statut</TableHead>
                    <TableHead>Installée</TableHead>
                    <TableHead />
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {data.installed.map((skill) => (
                    <TableRow key={skill.name}>
                      <TableCell className="font-medium">{skill.name}</TableCell>
                      <TableCell className="max-w-[16rem] truncate text-muted-foreground">
                        {skill.repo}
                      </TableCell>
                      <TableCell className="font-mono text-xs">{shortId(skill.commit)}</TableCell>
                      <TableCell>{skillStatusBadge(skill.status)}</TableCell>
                      <TableCell className="text-muted-foreground">
                        {relativeAgo(skill.installedAt)}
                      </TableCell>
                      <TableCell>
                        <Mutating>
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            className="text-destructive hover:text-destructive"
                            disabled={removeSkill.isPending}
                            onClick={() => {
                              removeSkill.mutate({ agent, name: skill.name });
                            }}
                          >
                            Retirer
                          </Button>
                        </Mutating>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
        </QueryState>
      </CardContent>
    </Card>
  );
}

function CapabilitiesCard({
  agent,
  capabilities,
}: {
  agent: string;
  capabilities: NonNullable<ConfigSummaryApiResponse['capabilities']>;
}): JSX.Element {
  const setCapabilities = useSetCapabilities();

  const patch = (
    field: keyof AdminCapabilitiesPatch,
    value: AdminCapabilitiesPatch[keyof AdminCapabilitiesPatch],
  ): void => {
    setCapabilities.mutate({ agent, patch: { [field]: value } });
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle>Capacités</CardTitle>
      </CardHeader>
      <CardContent className="grid gap-6 sm:grid-cols-2">
        <div className="flex items-center justify-between gap-2 sm:col-span-2">
          <Label htmlFor="cap-code-exec">Exécution de code</Label>
          <Switch
            id="cap-code-exec"
            checked={capabilities.codeExec}
            disabled={setCapabilities.isPending}
            onCheckedChange={(checked) => {
              patch('code_exec', checked);
            }}
          />
        </div>
        <div className="grid gap-2">
          <Label htmlFor="cap-subagents">Sous-agents</Label>
          <Select
            value={capabilities.subagents}
            onValueChange={(value) => {
              patch('subagents', value as AdminCapabilitiesPatch['subagents']);
            }}
          >
            <SelectTrigger id="cap-subagents">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="dynamic">dynamique</SelectItem>
              <SelectItem value="static">statique</SelectItem>
              <SelectItem value="off">désactivé</SelectItem>
            </SelectContent>
          </Select>
        </div>
        <div className="grid gap-2">
          <Label htmlFor="cap-skill-acquisition">Acquisition de compétences</Label>
          <Select
            value={capabilities.skillAcquisition}
            onValueChange={(value) => {
              patch('skill_acquisition', value as AdminCapabilitiesPatch['skill_acquisition']);
            }}
          >
            <SelectTrigger id="cap-skill-acquisition">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="auto">automatique</SelectItem>
              <SelectItem value="ask">sur demande</SelectItem>
              <SelectItem value="off">désactivée</SelectItem>
            </SelectContent>
          </Select>
        </div>
        <div className="grid gap-2">
          <Label htmlFor="cap-self-improvement">Auto-amélioration</Label>
          <Select
            value={capabilities.selfImprovement}
            onValueChange={(value) => {
              patch('self_improvement', value as AdminCapabilitiesPatch['self_improvement']);
            }}
          >
            <SelectTrigger id="cap-self-improvement">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="nightly">nocturne</SelectItem>
              <SelectItem value="off">désactivée</SelectItem>
            </SelectContent>
          </Select>
        </div>
      </CardContent>
    </Card>
  );
}

function GithubIntegrationCard({ agent }: { agent: string }): JSX.Element {
  const query = useIntegrations(agent);
  const [open, setOpen] = useState(false);
  const [pat, setPat] = useState('');
  const connectGithub = useConnectGithub();
  const checkIntegration = useCheckIntegration();
  const disconnectIntegration = useDisconnectIntegration();

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">GitHub</CardTitle>
      </CardHeader>
      <CardContent className="space-y-3">
        <QueryState
          isLoading={query.isLoading}
          error={query.error}
          data={query.data}
          errorLabel="Impossible de lire l'intégration"
          emptyMessage="Aucune donnée."
        >
          {(data) => (
            <div className="space-y-2 text-sm">
              <div className="flex items-center gap-2">
                {data.github.connected ? (
                  <Badge variant="ok">connecté</Badge>
                ) : (
                  <Badge variant="outline">aucune identité</Badge>
                )}
                {data.github.mode !== null ? (
                  <span className="text-muted-foreground">{data.github.mode}</span>
                ) : null}
              </div>
              {data.github.connected ? null : (
                <p className="text-muted-foreground">
                  Aucune identité GitHub — l'agent ne peut pas pousser. Il n'emprunte jamais celle
                  de la machine : connectez-lui un PAT fine-grained ou une GitHub App.
                </p>
              )}
              {data.github.account !== undefined ? (
                <p className="text-muted-foreground">{data.github.account}</p>
              ) : null}
              {data.github.broadScopes !== undefined && data.github.broadScopes.length > 0 ? (
                <p className="text-xs text-destructive">
                  Scopes larges détectés ({data.github.broadScopes.join(', ')}) — ce jeton peut bien
                  plus que pousser. Préférez un PAT fine-grained par dépôt.
                </p>
              ) : data.github.scopes !== undefined && data.github.scopes.length > 0 ? (
                <p className="text-xs text-muted-foreground">
                  scopes : {data.github.scopes.join(', ')}
                </p>
              ) : null}
              {data.github.lastCheck !== undefined ? (
                <p className="text-xs text-muted-foreground">
                  {data.github.lastCheck.ok ? 'ok' : 'échec'} · {data.github.lastCheck.detail} ·{' '}
                  {relativeAgo(data.github.lastCheck.at)}
                </p>
              ) : null}
              <div className="flex flex-wrap gap-2 pt-1">
                <Dialog open={open} onOpenChange={setOpen}>
                  <DialogTrigger asChild>
                    <Button type="button" size="sm" variant="outline">
                      Connecter
                    </Button>
                  </DialogTrigger>
                  <DialogContent>
                    <DialogHeader>
                      <DialogTitle>Connecter GitHub</DialogTitle>
                      <DialogDescription>
                        Le jeton n'est jamais réaffiché une fois enregistré.
                      </DialogDescription>
                    </DialogHeader>
                    <div className="grid gap-2 py-2">
                      <Label htmlFor="github-pat">Jeton d'accès personnel</Label>
                      <Input
                        id="github-pat"
                        type="password"
                        autoComplete="off"
                        value={pat}
                        onChange={(e) => {
                          setPat(e.target.value);
                        }}
                      />
                    </div>
                    <Mutating>
                      <Button
                        type="button"
                        disabled={pat.trim().length === 0 || connectGithub.isPending}
                        onClick={() => {
                          connectGithub.mutate(
                            { agent, pat },
                            {
                              onSuccess: () => {
                                setOpen(false);
                                setPat('');
                              },
                            },
                          );
                        }}
                      >
                        Connecter
                      </Button>
                    </Mutating>
                  </DialogContent>
                </Dialog>
                <Mutating>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={checkIntegration.isPending}
                    onClick={() => {
                      checkIntegration.mutate({ agent, kind: 'github' });
                    }}
                  >
                    Vérifier
                  </Button>
                </Mutating>
                <Mutating>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="text-destructive hover:text-destructive"
                    disabled={disconnectIntegration.isPending || !data.github.connected}
                    onClick={() => {
                      disconnectIntegration.mutate({ agent, kind: 'github' });
                    }}
                  >
                    Déconnecter
                  </Button>
                </Mutating>
              </div>
            </div>
          )}
        </QueryState>
      </CardContent>
    </Card>
  );
}

function SlackIntegrationCard({ agent }: { agent: string }): JSX.Element {
  const query = useIntegrations(agent);
  const [open, setOpen] = useState(false);
  const [botToken, setBotToken] = useState('');
  const [appToken, setAppToken] = useState('');
  const connectSlack = useConnectSlack();
  const checkIntegration = useCheckIntegration();
  const disconnectIntegration = useDisconnectIntegration();

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Slack</CardTitle>
      </CardHeader>
      <CardContent className="space-y-3">
        <QueryState
          isLoading={query.isLoading}
          error={query.error}
          data={query.data}
          errorLabel="Impossible de lire l'intégration"
          emptyMessage="Aucune donnée."
        >
          {(data) => (
            <div className="space-y-2 text-sm">
              <div className="flex items-center gap-2">
                {data.slack.connected ? (
                  <Badge variant="ok">connecté</Badge>
                ) : (
                  <Badge variant="outline">non connecté</Badge>
                )}
                {data.slack.team !== undefined ? (
                  <span className="text-muted-foreground">{data.slack.team}</span>
                ) : null}
              </div>
              {data.slack.lastCheck !== undefined ? (
                <p className="text-xs text-muted-foreground">
                  {data.slack.lastCheck.ok ? 'ok' : 'échec'} · {data.slack.lastCheck.detail} ·{' '}
                  {relativeAgo(data.slack.lastCheck.at)}
                </p>
              ) : null}
              <div className="flex flex-wrap gap-2 pt-1">
                <Dialog open={open} onOpenChange={setOpen}>
                  <DialogTrigger asChild>
                    <Button type="button" size="sm" variant="outline">
                      Connecter
                    </Button>
                  </DialogTrigger>
                  <DialogContent>
                    <DialogHeader>
                      <DialogTitle>Connecter Slack</DialogTitle>
                      <DialogDescription>
                        Les jetons ne sont jamais réaffichés une fois enregistrés.
                      </DialogDescription>
                    </DialogHeader>
                    <div className="grid gap-3 py-2">
                      <div className="grid gap-2">
                        <Label htmlFor="slack-bot-token">Jeton bot</Label>
                        <Input
                          id="slack-bot-token"
                          type="password"
                          autoComplete="off"
                          value={botToken}
                          onChange={(e) => {
                            setBotToken(e.target.value);
                          }}
                        />
                      </div>
                      <div className="grid gap-2">
                        <Label htmlFor="slack-app-token">Jeton app</Label>
                        <Input
                          id="slack-app-token"
                          type="password"
                          autoComplete="off"
                          value={appToken}
                          onChange={(e) => {
                            setAppToken(e.target.value);
                          }}
                        />
                      </div>
                    </div>
                    <Mutating>
                      <Button
                        type="button"
                        disabled={
                          botToken.trim().length === 0 ||
                          appToken.trim().length === 0 ||
                          connectSlack.isPending
                        }
                        onClick={() => {
                          connectSlack.mutate(
                            { agent, botToken, appToken },
                            {
                              onSuccess: () => {
                                setOpen(false);
                                setBotToken('');
                                setAppToken('');
                              },
                            },
                          );
                        }}
                      >
                        Connecter
                      </Button>
                    </Mutating>
                  </DialogContent>
                </Dialog>
                <Mutating>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={checkIntegration.isPending}
                    onClick={() => {
                      checkIntegration.mutate({ agent, kind: 'slack' });
                    }}
                  >
                    Vérifier
                  </Button>
                </Mutating>
                <Mutating>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="text-destructive hover:text-destructive"
                    disabled={disconnectIntegration.isPending || !data.slack.connected}
                    onClick={() => {
                      disconnectIntegration.mutate({ agent, kind: 'slack' });
                    }}
                  >
                    Déconnecter
                  </Button>
                </Mutating>
              </div>
            </div>
          )}
        </QueryState>
      </CardContent>
    </Card>
  );
}

/**
 * The mail channel (phase 9). Same three actions as the Slack card — connect,
 * check, disconnect — plus the two facts that decide whether the mailbox
 * actually works: how many senders may address the agent (zero means it hears
 * nobody) and whether an outbound mail needs a human approval.
 *
 * The application password field is never pre-filled and never read back: the
 * dashboard has no endpoint that could return it.
 */
function MailIntegrationCard({ agent }: { agent: string }): JSX.Element {
  const query = useIntegrations(agent);
  const [open, setOpen] = useState(false);
  const [provider, setProvider] = useState<'gmail' | 'yahoo' | 'outlook' | 'custom'>('gmail');
  const [address, setAddress] = useState('');
  const [appPassword, setAppPassword] = useState('');
  const connectMail = useConnectMail();
  const checkIntegration = useCheckIntegration();
  const disconnectIntegration = useDisconnectIntegration();

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Mail</CardTitle>
      </CardHeader>
      <CardContent className="space-y-3">
        <QueryState
          isLoading={query.isLoading}
          error={query.error}
          data={query.data}
          errorLabel="Impossible de lire l'intégration"
          emptyMessage="Aucune donnée."
        >
          {(data) => {
            // A dashboard SERVER older than this bundle (a long-running
            // instance started before the mail channel shipped) answers
            // `/api/admin/integrations` with no `mail` block at all. Reading
            // through it unguarded threw, and the error boundary took the
            // WHOLE Configuration tab down — an absent block means "no
            // mailbox", never a broken page.
            const mail = data.mail ?? { connected: false };
            return (
              <div className="space-y-2 text-sm">
                <div className="flex items-center gap-2">
                  {mail.connected ? (
                    <Badge variant="ok">connecté</Badge>
                  ) : (
                    <Badge variant="outline">non connecté</Badge>
                  )}
                  {mail.address !== undefined ? (
                    <span className="text-muted-foreground">{mail.address}</span>
                  ) : null}
                </div>
                {mail.connected ? (
                  <p className="text-xs text-muted-foreground">
                    {mail.provider} · envoi :{' '}
                    {mail.sendPolicy === 'auto' ? 'auto (domaines autorisés)' : 'approbation'} ·{' '}
                    {mail.allowedSenders === 0
                      ? 'aucun expéditeur autorisé'
                      : `${String(mail.allowedSenders ?? 0)} expéditeur(s) autorisé(s)`}
                  </p>
                ) : null}
                {mail.lastCheck !== undefined ? (
                  <p className="text-xs text-muted-foreground">
                    {mail.lastCheck.ok ? 'ok' : 'échec'} · {mail.lastCheck.detail} ·{' '}
                    {relativeAgo(mail.lastCheck.at)}
                  </p>
                ) : null}
                <div className="flex flex-wrap gap-2 pt-1">
                  <Dialog open={open} onOpenChange={setOpen}>
                    <DialogTrigger asChild>
                      <Button type="button" size="sm" variant="outline">
                        Connecter
                      </Button>
                    </DialogTrigger>
                    <DialogContent>
                      <DialogHeader>
                        <DialogTitle>Connecter une boîte mail</DialogTitle>
                        <DialogDescription>
                          Mot de passe d&apos;application du fournisseur (jamais le mot de passe du
                          compte). Il n&apos;est jamais réaffiché une fois enregistré.
                        </DialogDescription>
                      </DialogHeader>
                      <div className="grid gap-3 py-2">
                        <div className="grid gap-2">
                          <Label htmlFor="mail-provider">Fournisseur</Label>
                          <select
                            id="mail-provider"
                            className="h-9 rounded-md border border-input bg-background px-3 text-sm"
                            value={provider}
                            onChange={(e) => {
                              setProvider(e.target.value as typeof provider);
                            }}
                          >
                            <option value="gmail">Gmail</option>
                            <option value="yahoo">Yahoo</option>
                            <option value="outlook">Outlook.com</option>
                            <option value="custom">Autre (imap/smtp dans agent.yaml)</option>
                          </select>
                        </div>
                        <div className="grid gap-2">
                          <Label htmlFor="mail-address">Adresse</Label>
                          <Input
                            id="mail-address"
                            type="email"
                            autoComplete="off"
                            value={address}
                            onChange={(e) => {
                              setAddress(e.target.value);
                            }}
                          />
                        </div>
                        <div className="grid gap-2">
                          <Label htmlFor="mail-app-password">Mot de passe d&apos;application</Label>
                          <Input
                            id="mail-app-password"
                            type="password"
                            autoComplete="new-password"
                            value={appPassword}
                            onChange={(e) => {
                              setAppPassword(e.target.value);
                            }}
                          />
                        </div>
                      </div>
                      <Mutating>
                        <Button
                          type="button"
                          disabled={
                            address.trim().length === 0 ||
                            appPassword.trim().length === 0 ||
                            connectMail.isPending
                          }
                          onClick={() => {
                            connectMail.mutate(
                              { agent, provider, address, appPassword },
                              {
                                onSuccess: () => {
                                  setOpen(false);
                                  setAddress('');
                                  setAppPassword('');
                                },
                              },
                            );
                          }}
                        >
                          Connecter
                        </Button>
                      </Mutating>
                    </DialogContent>
                  </Dialog>
                  <Mutating>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={checkIntegration.isPending}
                      onClick={() => {
                        checkIntegration.mutate({ agent, kind: 'mail' });
                      }}
                    >
                      Vérifier
                    </Button>
                  </Mutating>
                  <Mutating>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className="text-destructive hover:text-destructive"
                      disabled={disconnectIntegration.isPending || !mail.connected}
                      onClick={() => {
                        disconnectIntegration.mutate({ agent, kind: 'mail' });
                      }}
                    >
                      Déconnecter
                    </Button>
                  </Mutating>
                </div>
              </div>
            );
          }}
        </QueryState>
      </CardContent>
    </Card>
  );
}

function ClaudeIntegrationCard({ agent }: { agent: string }): JSX.Element {
  const query = useIntegrations(agent);

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Claude</CardTitle>
      </CardHeader>
      <CardContent>
        {query.isLoading ? (
          <LoadingRows rows={2} />
        ) : query.error ? (
          <ErrorState error={query.error} label="Impossible de lire l'intégration" />
        ) : query.data === undefined ? (
          <EmptyState message="Aucune donnée." />
        ) : (
          <p className="text-sm text-muted-foreground">
            {query.data.claude.configDir ?? 'non configuré'}
          </p>
        )}
      </CardContent>
    </Card>
  );
}

function IntegrationsCard({ agent }: { agent: string }): JSX.Element {
  return (
    <Card>
      <CardHeader>
        <CardTitle>Intégrations</CardTitle>
      </CardHeader>
      <CardContent className="grid gap-4 md:grid-cols-2">
        <GithubIntegrationCard agent={agent} />
        <SlackIntegrationCard agent={agent} />
        <MailIntegrationCard agent={agent} />
        <ClaudeIntegrationCard agent={agent} />
      </CardContent>
    </Card>
  );
}

export function ConfigurationTab({ agent }: { agent: string }): JSX.Element {
  const query = useConfigSummary(agent);

  return (
    <QueryState
      isLoading={query.isLoading}
      error={query.error}
      data={query.data}
      errorLabel="Impossible de lire la configuration"
      emptyMessage="Aucune configuration disponible."
      rows={6}
    >
      {(summary) => {
        if (!summary.available) {
          return (
            <ErrorState
              error={summary.detail ?? summary.error ?? 'configuration indisponible'}
              label="Configuration indisponible"
            />
          );
        }
        return (
          <div className="space-y-4">
            <SummaryCard summary={summary} />
            <ModelCard agent={agent} summary={summary} />
            <SkillsCard agent={agent} />
            {summary.capabilities !== undefined ? (
              <CapabilitiesCard agent={agent} capabilities={summary.capabilities} />
            ) : null}
            <IntegrationsCard agent={agent} />
            <MailSettingsCard agent={agent} summary={summary} />
            <PeersCard agent={agent} summary={summary} />
          </div>
        );
      }}
    </QueryState>
  );
}
