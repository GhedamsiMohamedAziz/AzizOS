/**
 * Two cards on an agent's Configuration tab (lot « P2/P3 » §3): the mail
 * channel's operational settings, and the peer directory.
 *
 * ## Why they are separate from "Intégrations"
 *
 * Connecting a mailbox is a one-off act by whoever holds the application
 * password; tuning who may write to the agent and whether it may answer
 * without asking is a recurring governance decision made by somebody else,
 * often months later. The Intégrations card keeps the first (and is the only
 * place a secret is ever typed); these two own the second, and no credential
 * passes through either.
 *
 * ## Why both end with "redéploiement requis"
 *
 * Both write `agent.yaml`, which the host reads ONCE, at spawn. A change here
 * is inert until the agent restarts, so each card says so and offers the
 * restart rather than leaving the operator to wonder why nothing happened —
 * behind the same confirmation every other lifecycle action uses.
 *
 * ## Why peers are chosen by NAME
 *
 * `slack.peer_agents` stores Slack user ids, and the browser has no business
 * supplying one: the server resolves each name against the id `aziz team link`
 * recorded from a real `auth.test`. A colleague whose id was never resolved
 * therefore cannot be a peer, and is listed as such instead of silently
 * missing from the picker.
 */
import { useState } from 'react';
import { RotateCw } from 'lucide-react';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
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
import { EmptyState } from '@/components/states';
import { ServerChangedBanner } from '@/components/server-changed-banner';
import { StringListEditor } from '@/components/string-list-editor';
import { ConfirmedAction } from '@/features/agents/agent-actions';
import { Mutating } from '@/features/shell/session';
import { useAgents } from '@/api/queries';
import { useRestartAgent, useSetMailSettings, useSetPeerAgents } from '@/api/mutations';
import { useServerDraft } from '@/lib/use-server-draft';
import type { ConfigSummaryApiResponse } from '@/api/types';

/** The banner + restart button both cards end with. */
function RedeployNotice({ agent, dirty }: { agent: string; dirty: boolean }): JSX.Element | null {
  const restart = useRestartAgent();
  if (!dirty) return null;
  return (
    <div
      className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-warn/40 bg-warn/10 p-3 text-sm"
      data-testid="redeploy-required"
    >
      <span>
        Redéploiement requis : « {agent} » lit sa configuration au démarrage, la modification n’est
        pas encore active.
      </span>
      <Mutating>
        <ConfirmedAction
          label="Redémarrer"
          icon={<RotateCw className="mr-2 h-4 w-4" />}
          variant="outline"
          pending={restart.isPending}
          title={`Redémarrer ${agent} ?`}
          description={`L'hôte de « ${agent} » va être arrêté puis relancé pour appliquer la nouvelle configuration. Toute tâche en cours est interrompue.`}
          confirmLabel="Redémarrer"
          onConfirm={() => {
            restart.mutate(agent);
          }}
        />
      </Mutating>
    </div>
  );
}

/** `mail.poll_interval` is a duration string; anything else is refused server-side. */
const DURATION_PATTERN = /^\d+(s|m|h)$/;

/** The mail card's editable set, compared as a whole. */
interface MailDraft {
  allowSenders: string[];
  sendPolicy: 'ask' | 'auto';
  autoSendDomains: string[];
  pollInterval: string;
}

/** The peer card's editable set. */
interface PeersDraft {
  selected: string[];
  limit: string;
}

const DEFAULT_PEER_LIMIT = '6';

const EMPTY_MAIL: MailDraft = {
  allowSenders: [],
  sendPolicy: 'ask',
  autoSendDomains: [],
  pollInterval: '2m',
};

const EMPTY_PEERS: PeersDraft = { selected: [], limit: DEFAULT_PEER_LIMIT };

const sameList = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((value, index) => value === b[index]);

const sameMail = (a: MailDraft, b: MailDraft): boolean =>
  sameList(a.allowSenders, b.allowSenders) &&
  a.sendPolicy === b.sendPolicy &&
  sameList(a.autoSendDomains, b.autoSendDomains) &&
  a.pollInterval === b.pollInterval;

const samePeers = (a: PeersDraft, b: PeersDraft): boolean =>
  sameList(a.selected, b.selected) && a.limit === b.limit;

export function MailSettingsCard({
  agent,
  summary,
}: {
  agent: string;
  summary: ConfigSummaryApiResponse;
}): JSX.Element {
  const mail = summary.mail;
  const setMailSettings = useSetMailSettings();
  const [saved, setSaved] = useState(false);

  /**
   * The config summary polls every ten seconds, so this form is the one most
   * exposed to the seeding bug: overwriting a half-typed allow-list would be
   * maddening, and showing a stale one would be wrong. `useServerDraft` gives
   * both — the draft is never touched, and a settings change made elsewhere
   * announces itself instead of being swallowed by the poll.
   */
  const draft = useServerDraft<MailDraft>(
    agent,
    mail === undefined
      ? undefined
      : {
          allowSenders: mail.allowSenders,
          sendPolicy: mail.sendPolicy,
          autoSendDomains: mail.autoSendDomains,
          pollInterval: mail.pollInterval,
        },
    sameMail,
  );
  const { allowSenders, sendPolicy, autoSendDomains, pollInterval } = draft.value ?? EMPTY_MAIL;
  const dirty = draft.dirty;

  if (mail === undefined) {
    return (
      <Card>
        <CardHeader>
          <CardTitle>Réglages mail</CardTitle>
        </CardHeader>
        <CardContent>
          <EmptyState message="Aucune boîte mail : connectez-en une depuis la carte Intégrations." />
        </CardContent>
      </Card>
    );
  }

  const validInterval = DURATION_PATTERN.test(pollInterval.trim());

  return (
    <Card>
      <CardHeader>
        <CardTitle>Réglages mail</CardTitle>
        <CardDescription>
          Qui peut donner des ordres à cet agent par courriel, et ce qu’il a le droit d’envoyer sans
          approbation. Aucun identifiant n’est lu ni écrit ici.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {draft.incoming !== undefined ? (
          <ServerChangedBanner
            what="Ces réglages"
            testId="mail-settings-server-changed"
            onReload={draft.reload}
            onKeep={draft.keep}
          />
        ) : null}
        <StringListEditor
          id="mail-allow-senders"
          label="Expéditeurs autorisés"
          hint="Une adresse complète (leo@example.com) ou un domaine entier (@example.com)."
          placeholder="leo@example.com"
          values={allowSenders}
          emptyMessage="Liste vide : l’agent n’écoute personne."
          onChange={(next) => {
            draft.setValue({ allowSenders: next, sendPolicy, autoSendDomains, pollInterval });
          }}
        />

        <div className="grid gap-4 sm:grid-cols-2">
          <div className="grid gap-2">
            <Label htmlFor="mail-send-policy">Politique d’envoi</Label>
            <Select
              value={sendPolicy}
              onValueChange={(value) => {
                draft.setValue({
                  allowSenders,
                  sendPolicy: value as 'ask' | 'auto',
                  autoSendDomains,
                  pollInterval,
                });
              }}
            >
              <SelectTrigger id="mail-send-policy">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="ask">approbation pour chaque envoi</SelectItem>
                <SelectItem value="auto">automatique vers les domaines listés</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <div className="grid gap-2">
            <Label htmlFor="mail-poll-interval">Intervalle de relève</Label>
            <Input
              id="mail-poll-interval"
              className="h-9"
              placeholder="2m"
              value={pollInterval}
              onChange={(e) => {
                draft.setValue({
                  allowSenders,
                  sendPolicy,
                  autoSendDomains,
                  pollInterval: e.target.value,
                });
              }}
            />
            <p className="text-xs text-muted-foreground">
              Une durée : <code className="font-mono">30s</code>,{' '}
              <code className="font-mono">2m</code>, <code className="font-mono">1h</code>.
            </p>
          </div>
        </div>

        <StringListEditor
          id="mail-auto-send-domains"
          label="Domaines en envoi automatique"
          hint="Consultés uniquement sous la politique « automatique ». Vide, tout envoi est soumis à approbation."
          placeholder="example.com"
          values={autoSendDomains}
          emptyMessage="Aucun domaine : tout envoi demande une approbation."
          onChange={(next) => {
            draft.setValue({ allowSenders, sendPolicy, autoSendDomains: next, pollInterval });
          }}
        />

        <Mutating>
          <Button
            type="button"
            data-testid="mail-settings-save"
            disabled={!dirty || !validInterval || setMailSettings.isPending}
            onClick={() => {
              setMailSettings.mutate(
                {
                  agent,
                  allowSenders,
                  sendPolicy,
                  autoSendDomains,
                  pollInterval: pollInterval.trim(),
                },
                {
                  onSuccess: () => {
                    draft.markSaved({
                      allowSenders,
                      sendPolicy,
                      autoSendDomains,
                      pollInterval: pollInterval.trim(),
                    });
                    setSaved(true);
                  },
                },
              );
            }}
          >
            Enregistrer
          </Button>
        </Mutating>
        {!validInterval ? (
          <p className="text-xs text-destructive">
            Intervalle invalide : attendu <code className="font-mono">30s</code>,{' '}
            <code className="font-mono">2m</code> ou <code className="font-mono">1h</code>.
          </p>
        ) : null}

        <RedeployNotice agent={agent} dirty={saved} />
      </CardContent>
    </Card>
  );
}

export function PeersCard({
  agent,
  summary,
}: {
  agent: string;
  summary: ConfigSummaryApiResponse;
}): JSX.Element {
  const agents = useAgents();
  const setPeerAgents = useSetPeerAgents();
  const [saved, setSaved] = useState(false);
  const currentPeers = summary.peers ?? [];
  const currentLimit = summary.slack?.peerExchangeLimit;

  // `currentPeers` is a fresh array on every ten-second poll; its CONTENT is
  // what matters, which is exactly what `samePeers` compares — so an unchanged
  // poll is a no-op by identity and cannot disturb a selection in progress.
  const draft = useServerDraft<PeersDraft>(
    agent,
    {
      selected: currentPeers.map((peer) => peer.name),
      limit: currentLimit !== undefined ? String(currentLimit) : DEFAULT_PEER_LIMIT,
    },
    samePeers,
  );
  const { selected, limit } = draft.value ?? EMPTY_PEERS;
  const dirty = draft.dirty;

  const candidates = (agents.data ?? []).filter((entry) => entry.name !== agent);
  const parsedLimit = Number.parseInt(limit, 10);
  const validLimit = Number.isInteger(parsedLimit) && parsedLimit >= 1;

  return (
    <Card>
      <CardHeader>
        <CardTitle>Pairs</CardTitle>
        <CardDescription>
          Les collègues que cet agent reconnaît comme des agents plutôt que comme des humains.
          Déclarer un pair n’est jamais une permission :{' '}
          <code className="font-mono">allow_users</code> reste seul juge de qui peut être entendu.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {draft.incoming !== undefined ? (
          <ServerChangedBanner
            what="Cette liste de pairs"
            testId="peers-server-changed"
            onReload={draft.reload}
            onKeep={draft.keep}
          />
        ) : null}
        {candidates.length === 0 ? (
          <EmptyState message="Aucun autre agent dans la flotte." />
        ) : (
          <ul className="space-y-2" data-testid="peer-candidates">
            {candidates.map((candidate) => {
              const linkable = candidate.slackUserId != null;
              return (
                <li
                  key={candidate.name}
                  className="flex items-center justify-between gap-3 rounded-md border p-2"
                >
                  <div className="min-w-0">
                    <p className="text-sm font-medium">{candidate.name}</p>
                    <p className="truncate text-xs text-muted-foreground">
                      {linkable ? (
                        <span className="font-mono">{candidate.slackUserId}</span>
                      ) : (
                        'identité Slack inconnue — lancez « aziz team link »'
                      )}
                    </p>
                  </div>
                  <Switch
                    aria-label={`Pair ${candidate.name}`}
                    checked={selected.includes(candidate.name)}
                    disabled={!linkable}
                    onCheckedChange={(checked) => {
                      draft.setValue({
                        selected: checked
                          ? [...selected, candidate.name]
                          : selected.filter((name) => name !== candidate.name),
                        limit,
                      });
                    }}
                  />
                </li>
              );
            })}
          </ul>
        )}

        <div className="grid gap-2 sm:max-w-xs">
          <Label htmlFor="peer-exchange-limit">Limite d’échanges par fil</Label>
          <Input
            id="peer-exchange-limit"
            type="number"
            min={1}
            className="h-9"
            value={limit}
            onChange={(e) => {
              draft.setValue({ selected, limit: e.target.value });
            }}
          />
          <p className="text-xs text-muted-foreground">
            Tours déclenchés par un pair, les deux côtés confondus, avant que l’agent s’arrête et
            demande un humain. Un message humain remet le compteur à zéro.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Mutating>
            <Button
              type="button"
              data-testid="peers-save"
              disabled={!dirty || !validLimit || setPeerAgents.isPending}
              onClick={() => {
                setPeerAgents.mutate(
                  { agent, peers: selected, exchangeLimit: parsedLimit },
                  {
                    onSuccess: () => {
                      draft.markSaved({ selected, limit });
                      setSaved(true);
                    },
                  },
                );
              }}
            >
              Enregistrer
            </Button>
          </Mutating>
          <Badge variant="outline" className="font-normal">
            {String(selected.length)} pair(s)
          </Badge>
        </div>

        <RedeployNotice agent={agent} dirty={saved} />
      </CardContent>
    </Card>
  );
}
