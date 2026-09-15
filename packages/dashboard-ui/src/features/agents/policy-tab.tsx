/** Politique — règles auto/ask/deny, délais d'attente et simulateur. */
import { useState } from 'react';
import { Lock, X } from 'lucide-react';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip';
import { EmptyState, ErrorState, QueryState } from '@/components/states';
import { useConfigSummary, usePolicyTest } from '@/api/queries';
import { usePatchPolicy } from '@/api/mutations';
import type { AdminPolicyPatch, ConfigSummaryApiResponse } from '@/api/types';
import { ADMIN_ONLY_REASON, usePermissions } from '@/features/shell/session';
import { Mutating } from '@/features/shell/session';

type Tier = 'auto' | 'ask' | 'deny';

const ADD_KEY: Record<Tier, keyof AdminPolicyPatch> = {
  auto: 'addAuto',
  ask: 'addAsk',
  deny: 'addDeny',
};

const REMOVE_KEY: Record<Tier, keyof AdminPolicyPatch> = {
  auto: 'removeAuto',
  ask: 'removeAsk',
  deny: 'removeDeny',
};

const TIER_LABEL: Record<Tier, string> = {
  auto: 'Automatique',
  ask: 'Demander',
  deny: 'Refuser',
};

function ChipsEditor({
  agent,
  tier,
  rules,
  protectedRules,
  count,
}: {
  agent: string;
  tier: Tier;
  rules: string[];
  protectedRules: string[];
  count: number;
}): JSX.Element {
  const [draft, setDraft] = useState('');
  const patchPolicy = usePatchPolicy();
  const protectedSet = new Set(protectedRules);
  // `deny` is what STOPS an agent doing something: widening or narrowing it is
  // governance, so the server reserves it to an admin (`handlePatchPolicy`).
  // An operator still READS the rules — they just cannot edit them.
  const editable = usePermissions().editDenyRules || tier !== 'deny';

  const addRule = (): void => {
    const rule = draft.trim();
    if (rule.length === 0) return;
    patchPolicy.mutate(
      { agent, patch: { [ADD_KEY[tier]]: [rule] } },
      { onSuccess: () => setDraft('') },
    );
  };

  const removeRule = (rule: string): void => {
    patchPolicy.mutate({ agent, patch: { [REMOVE_KEY[tier]]: [rule] } });
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">{TIER_LABEL[tier]}</CardTitle>
        <CardDescription>{count} règle(s)</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        {rules.length === 0 ? (
          <p className="text-sm text-muted-foreground">Aucune règle.</p>
        ) : (
          <div className="flex flex-wrap gap-2">
            {rules.map((rule) => {
              const isProtected = protectedSet.has(rule);
              if (isProtected) {
                return (
                  <TooltipProvider key={rule}>
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <Badge variant="outline" className="gap-1">
                          <Lock className="h-3 w-3" aria-hidden="true" />
                          {rule}
                        </Badge>
                      </TooltipTrigger>
                      <TooltipContent>règle protégée, non modifiable</TooltipContent>
                    </Tooltip>
                  </TooltipProvider>
                );
              }
              return (
                <Badge key={rule} variant="secondary" className="gap-1">
                  {rule}
                  <button
                    type="button"
                    aria-label={`Retirer la règle ${rule}`}
                    className="rounded-full hover:text-destructive focus-visible:outline-none"
                    disabled={patchPolicy.isPending || !editable}
                    title={editable ? undefined : ADMIN_ONLY_REASON}
                    onClick={() => {
                      removeRule(rule);
                    }}
                  >
                    <X className="h-3 w-3" aria-hidden="true" />
                  </button>
                </Badge>
              );
            })}
          </div>
        )}
        <div className="flex gap-2" hidden={!editable}>
          <Input
            aria-label={`Nouvelle règle ${TIER_LABEL[tier]}`}
            value={draft}
            placeholder="ex. Bash(git *)"
            onChange={(e) => {
              setDraft(e.target.value);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                addRule();
              }
            }}
          />
          <Button
            type="button"
            variant="outline"
            disabled={draft.trim().length === 0 || patchPolicy.isPending}
            onClick={addRule}
          >
            Ajouter
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}

function TimeoutsCard({
  agent,
  policy,
}: {
  agent: string;
  policy: NonNullable<ConfigSummaryApiResponse['policy']>;
}): JSX.Element {
  const [askTimeout, setAskTimeout] = useState(policy.askTimeout);
  const [overrideMatch, setOverrideMatch] = useState('');
  const [overrideTimeout, setOverrideTimeout] = useState('');
  const patchPolicy = usePatchPolicy();

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Délais d'attente</CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="grid gap-2 sm:max-w-xs">
          <Label htmlFor="ask-timeout">Délai « demander » par défaut</Label>
          <div className="flex gap-2">
            <Input
              id="ask-timeout"
              value={askTimeout}
              onChange={(e) => {
                setAskTimeout(e.target.value);
              }}
            />
            <Mutating>
              <Button
                type="button"
                variant="outline"
                disabled={askTimeout.trim().length === 0 || patchPolicy.isPending}
                onClick={() => {
                  patchPolicy.mutate({ agent, patch: { setAskTimeout: askTimeout.trim() } });
                }}
              >
                Enregistrer
              </Button>
            </Mutating>
          </div>
        </div>
        <div className="space-y-3">
          <p className="text-sm text-muted-foreground">
            Surcharges par règle. Enregistrer remplace la liste entière : le tableau ci-dessous est
            toujours l’état complet des surcharges après modification.
          </p>
          {policy.askTimeouts.length === 0 ? (
            <EmptyState message="Aucune surcharge configurée." />
          ) : (
            <div className="overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Correspondance</TableHead>
                    <TableHead>Délai</TableHead>
                    <TableHead className="w-16" />
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {policy.askTimeouts.map((override) => (
                    <TableRow key={override.match}>
                      <TableCell className="font-mono text-xs">{override.match}</TableCell>
                      <TableCell>{override.timeout}</TableCell>
                      <TableCell>
                        <Mutating>
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon"
                            className="h-7 w-7"
                            aria-label={`Retirer la surcharge ${override.match}`}
                            disabled={patchPolicy.isPending}
                            onClick={() => {
                              patchPolicy.mutate({
                                agent,
                                patch: {
                                  setAskTimeouts: policy.askTimeouts.filter(
                                    (entry) => entry.match !== override.match,
                                  ),
                                },
                              });
                            }}
                          >
                            <X className="h-4 w-4" aria-hidden="true" />
                          </Button>
                        </Mutating>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
          <div className="flex flex-wrap items-end gap-2">
            <div className="grid gap-2">
              <Label htmlFor="ask-timeout-match">Correspondance</Label>
              <Input
                id="ask-timeout-match"
                value={overrideMatch}
                placeholder="ex. Bash(git push *)"
                onChange={(e) => {
                  setOverrideMatch(e.target.value);
                }}
              />
            </div>
            <div className="grid gap-2">
              <Label htmlFor="ask-timeout-value">Délai</Label>
              <Input
                id="ask-timeout-value"
                value={overrideTimeout}
                placeholder="ex. 10m"
                className="w-28"
                onChange={(e) => {
                  setOverrideTimeout(e.target.value);
                }}
              />
            </div>
            <Mutating>
              <Button
                type="button"
                variant="outline"
                disabled={
                  overrideMatch.trim().length === 0 ||
                  overrideTimeout.trim().length === 0 ||
                  patchPolicy.isPending
                }
                onClick={() => {
                  const match = overrideMatch.trim();
                  const timeout = overrideTimeout.trim();
                  patchPolicy.mutate(
                    {
                      agent,
                      patch: {
                        setAskTimeouts: [
                          ...policy.askTimeouts.filter((entry) => entry.match !== match),
                          { match, timeout },
                        ],
                      },
                    },
                    {
                      onSuccess: () => {
                        setOverrideMatch('');
                        setOverrideTimeout('');
                      },
                    },
                  );
                }}
              >
                Ajouter la surcharge
              </Button>
            </Mutating>
          </div>
        </div>
      </CardContent>
    </Card>
  );
}

function decisionBadge(decision: 'auto' | 'ask' | 'deny'): JSX.Element {
  if (decision === 'auto') return <Badge variant="ok">auto</Badge>;
  if (decision === 'ask') return <Badge variant="warn">ask</Badge>;
  return <Badge variant="destructive">deny</Badge>;
}

function SimulatorCard({ agent }: { agent: string }): JSX.Element {
  const [tool, setTool] = useState('');
  const [input, setInput] = useState('');
  const [enabled, setEnabled] = useState(false);
  const query = usePolicyTest(agent, tool, input, enabled);

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Simulateur</CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="grid gap-2">
            <Label htmlFor="sim-tool">Outil</Label>
            <Input
              id="sim-tool"
              value={tool}
              required
              onChange={(e) => {
                setTool(e.target.value);
                setEnabled(false);
              }}
            />
          </div>
          <div className="grid gap-2">
            <Label htmlFor="sim-input">Entrée (optionnelle)</Label>
            <Input
              id="sim-input"
              value={input}
              onChange={(e) => {
                setInput(e.target.value);
                setEnabled(false);
              }}
            />
          </div>
        </div>
        <Button
          type="button"
          disabled={tool.trim().length === 0}
          onClick={() => {
            setEnabled(true);
          }}
        >
          Tester
        </Button>
        {enabled ? (
          <QueryState
            isLoading={query.isLoading}
            error={query.error}
            data={query.data}
            errorLabel="Impossible de tester la politique"
            emptyMessage="Aucun résultat."
          >
            {(result) =>
              !result.ok ? (
                <ErrorState error={result.error ?? 'test refusé'} label="Test refusé" />
              ) : (
                <div className="space-y-1 rounded-md border p-3 text-sm">
                  <div className="flex items-center gap-2">
                    {result.decision !== undefined ? decisionBadge(result.decision) : null}
                    {result.rule !== null && result.rule !== undefined ? (
                      <span className="font-mono text-xs text-muted-foreground">{result.rule}</span>
                    ) : null}
                  </div>
                  {result.reason !== undefined ? (
                    <p className="text-muted-foreground">{result.reason}</p>
                  ) : null}
                </div>
              )
            }
          </QueryState>
        ) : null}
      </CardContent>
    </Card>
  );
}

export function PolicyTab({ agent }: { agent: string }): JSX.Element {
  const query = useConfigSummary(agent);

  return (
    <QueryState
      isLoading={query.isLoading}
      error={query.error}
      data={query.data}
      errorLabel="Impossible de lire la politique"
      emptyMessage="Aucune politique disponible."
      rows={6}
    >
      {(summary) => {
        if (!summary.available || summary.policy === undefined) {
          return (
            <ErrorState
              error={summary.detail ?? summary.error ?? 'politique indisponible'}
              label="Politique indisponible"
            />
          );
        }
        const policy = summary.policy;
        return (
          <div className="space-y-4">
            <div className="grid gap-4 md:grid-cols-3">
              <ChipsEditor
                agent={agent}
                tier="auto"
                rules={policy.autoAll}
                protectedRules={[]}
                count={policy.autoCount}
              />
              <ChipsEditor
                agent={agent}
                tier="ask"
                rules={policy.ask}
                protectedRules={[]}
                count={policy.askCount}
              />
              <ChipsEditor
                agent={agent}
                tier="deny"
                rules={policy.deny}
                protectedRules={policy.protectedDeny}
                count={policy.denyCount}
              />
            </div>
            <TimeoutsCard agent={agent} policy={policy} />
            <SimulatorCard agent={agent} />
          </div>
        );
      }}
    </QueryState>
  );
}
