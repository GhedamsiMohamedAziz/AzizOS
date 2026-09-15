/**
 * The supervisor itself: is `aziz watch` running, under which pid, since when,
 * how often it ticks — and the three buttons that act on it (lot « P2/P3 » §1).
 *
 * "Jamais lancé" and "arrêté" are DIFFERENT states and are shown as such: the
 * first means no `watch-audit.ndjson` was ever written, the second means one
 * exists but nothing holds the pid any more — the first is a setup gap, the
 * second an incident.
 *
 * ## The mode matters, so it is on screen
 *
 * A supervisor installed as a launchd service is stopped with `bootout` and
 * restarted with `kickstart -k`; a detached one is stopped with a signal.
 * Which of the two will happen is not deducible from the outcome, so the card
 * names it before the operator clicks, and the confirmation dialog repeats it.
 *
 * ## Why the interval needs a restart
 *
 * The running process holds its `setInterval` from the value it read at boot.
 * Writing a new interval into `config.json` therefore changes nothing until it
 * restarts — so the card compares the CONFIGURED interval to the one the live
 * supervisor actually booted with (carried by its own `watch.started` event)
 * and raises a banner while they disagree. Claiming the change was applied
 * would be the easy lie here.
 */
import { useEffect, useState } from 'react';
import { Play, RotateCw, Square } from 'lucide-react';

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
import { EmptyState, QueryState } from '@/components/states';
import { ConfirmedAction } from '@/features/agents/agent-actions';
import { WatchTimeline } from '@/features/supervision/watch-timeline';
import { Mutating } from '@/features/shell/session';
import { useWatch } from '@/api/queries';
import { useRestartWatch, useSetWatchInterval, useStartWatch, useStopWatch } from '@/api/mutations';
import { relativeAgo } from '@/lib/format';
import type { WatchApiResponse } from '@/api/types';

/** The same bounds `@aziz/core`'s `normalizeWatchInterval` clamps to, in seconds. */
const MIN_INTERVAL_S = 5;
const MAX_INTERVAL_S = 600;

function statusBadge(watch: WatchApiResponse): JSX.Element {
  if (!watch.launched) return <Badge variant="outline">jamais lancé</Badge>;
  if (!watch.supervisor.alive) return <Badge variant="destructive">arrêté</Badge>;
  return (
    <Badge variant="ok">
      actif{watch.supervisor.pid !== null ? ` · pid ${String(watch.supervisor.pid)}` : ''}
    </Badge>
  );
}

/** `launchd` or the detached process, spelled out — it decides what the buttons do. */
function modeLabel(watch: WatchApiResponse): string {
  return watch.mode === 'launchd'
    ? `service launchd dev.aziz.watch${watch.plistPath !== undefined ? ` (${watch.plistPath})` : ''}`
    : 'processus détaché aziz watch';
}

function secondsText(ms: number | null | undefined): string {
  return ms == null ? '—' : `${String(Math.round(ms / 1000))} s`;
}

/**
 * The interval editor. Seeded from the server and re-seeded whenever the
 * server's value changes UNDER an untouched field: an operator typing in this
 * box must not have his input overwritten by the 10 s poll, and an operator
 * who is not typing must not be shown a stale number.
 */
function IntervalEditor({ watch }: { watch: WatchApiResponse }): JSX.Element {
  const configured = watch.configuredIntervalMs;
  const [seconds, setSeconds] = useState('');
  const [dirty, setDirty] = useState(false);
  const setInterval = useSetWatchInterval();

  useEffect(() => {
    if (!dirty && configured !== undefined) setSeconds(String(Math.round(configured / 1000)));
  }, [configured, dirty]);

  const parsed = Number.parseInt(seconds, 10);
  const valid = Number.isFinite(parsed) && parsed >= MIN_INTERVAL_S && parsed <= MAX_INTERVAL_S;

  return (
    <div className="flex flex-wrap items-end gap-3">
      <div className="grid gap-1.5">
        <Label htmlFor="watch-interval" className="text-xs">
          Intervalle de surveillance (secondes)
        </Label>
        <Input
          id="watch-interval"
          type="number"
          min={MIN_INTERVAL_S}
          max={MAX_INTERVAL_S}
          className="h-8 w-32"
          value={seconds}
          onChange={(e) => {
            setSeconds(e.target.value);
            setDirty(true);
          }}
        />
      </div>
      <Button
        type="button"
        size="sm"
        className="h-8"
        data-testid="watch-interval-save"
        disabled={!valid || setInterval.isPending}
        onClick={() => {
          setInterval.mutate(
            { intervalMs: parsed * 1000 },
            {
              onSuccess: () => {
                setDirty(false);
              },
            },
          );
        }}
      >
        Enregistrer
      </Button>
      <p className="text-xs text-muted-foreground">
        Entre {String(MIN_INTERVAL_S)} et {String(MAX_INTERVAL_S)} s. Appliqué au prochain démarrage
        du superviseur.
      </p>
    </div>
  );
}

/** Start / stop / restart, each behind its own confirmation. */
function ControlButtons({ watch }: { watch: WatchApiResponse }): JSX.Element {
  const start = useStartWatch();
  const stop = useStopWatch();
  const restart = useRestartWatch();
  const alive = watch.supervisor.alive;
  const via = watch.mode === 'launchd' ? 'via launchd' : 'via le processus détaché';

  return (
    <div className="flex flex-wrap items-center gap-2">
      <ConfirmedAction
        label="Démarrer"
        icon={<Play className="mr-2 h-4 w-4" />}
        variant="default"
        pending={start.isPending}
        {...(alive ? { disabledReason: 'superviseur déjà actif' } : {})}
        title="Démarrer le superviseur ?"
        description={`Un superviseur va être démarré ${via}. Il redéploiera tout agent qu'il trouve arrêté sans marqueur d'arrêt volontaire.`}
        confirmLabel="Démarrer"
        onConfirm={() => {
          start.mutate();
        }}
      />
      <ConfirmedAction
        label="Arrêter"
        icon={<Square className="mr-2 h-4 w-4" />}
        variant="outline"
        pending={stop.isPending}
        {...(alive ? {} : { disabledReason: 'superviseur arrêté' })}
        title="Arrêter le superviseur ?"
        description={`Le superviseur va être arrêté ${via}. Plus aucun agent ne sera redémarré automatiquement tant qu'il ne tourne pas.`}
        confirmLabel="Arrêter"
        onConfirm={() => {
          stop.mutate();
        }}
      />
      <ConfirmedAction
        label="Redémarrer"
        icon={<RotateCw className="mr-2 h-4 w-4" />}
        variant="outline"
        pending={restart.isPending}
        title="Redémarrer le superviseur ?"
        description={`Le superviseur va être arrêté puis relancé ${via}, et repartira avec l'intervalle actuellement enregistré.`}
        confirmLabel="Redémarrer"
        onConfirm={() => {
          restart.mutate();
        }}
      />
    </div>
  );
}

export function SupervisorCard(): JSX.Element {
  const query = useWatch();

  return (
    <Card>
      <CardHeader>
        <CardTitle>Superviseur</CardTitle>
        <CardDescription>
          <code className="font-mono">aziz watch</code> et les vingt derniers incidents qu’il a
          journalisés.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <QueryState
          isLoading={query.isLoading}
          error={query.error}
          data={query.data}
          errorLabel="Impossible de lire le superviseur"
          emptyMessage="Aucune donnée de supervision."
          rows={5}
        >
          {(watch) => {
            const lastEvent = watch.events[0];
            return (
              <div className="space-y-6">
                <div className="flex flex-wrap items-center gap-3">
                  <span data-testid="watch-status">{statusBadge(watch)}</span>
                  <span className="text-sm text-muted-foreground">
                    {lastEvent !== undefined
                      ? `dernier événement ${relativeAgo(lastEvent.ts)}`
                      : 'aucun événement journalisé'}
                  </span>
                  {watch.startedAt != null ? (
                    <span className="text-sm text-muted-foreground" title={watch.startedAt}>
                      démarré {relativeAgo(watch.startedAt)}
                    </span>
                  ) : null}
                </div>

                <dl className="grid gap-x-6 gap-y-1 text-sm sm:grid-cols-2">
                  <div className="flex justify-between gap-2 border-b py-1">
                    <dt className="text-muted-foreground">Mode</dt>
                    <dd className="text-right font-medium" data-testid="watch-mode">
                      {modeLabel(watch)}
                    </dd>
                  </div>
                  <div className="flex justify-between gap-2 border-b py-1">
                    <dt className="text-muted-foreground">Intervalle configuré</dt>
                    <dd className="text-right font-medium">
                      {secondsText(watch.configuredIntervalMs)}
                    </dd>
                  </div>
                  <div className="flex justify-between gap-2 border-b py-1">
                    <dt className="text-muted-foreground">Intervalle en cours</dt>
                    <dd className="text-right font-medium">
                      {secondsText(watch.runningIntervalMs)}
                    </dd>
                  </div>
                </dl>

                {watch.restartRequired === true ? (
                  <p
                    className="rounded-md border border-warn/40 bg-warn/10 p-3 text-sm"
                    data-testid="watch-restart-required"
                  >
                    Redémarrage requis : le superviseur tourne encore à{' '}
                    {secondsText(watch.runningIntervalMs)} alors que la configuration demande{' '}
                    {secondsText(watch.configuredIntervalMs)}.
                  </p>
                ) : null}

                <Mutating>
                  <div className="space-y-4">
                    <ControlButtons watch={watch} />
                    <IntervalEditor watch={watch} />
                  </div>
                </Mutating>

                <section className="space-y-3">
                  <h3 className="text-sm font-medium">Derniers événements</h3>
                  {watch.events.length === 0 ? (
                    <EmptyState message="Aucun incident détecté par aziz watch." />
                  ) : (
                    <WatchTimeline events={watch.events} />
                  )}
                </section>

                <section className="space-y-3">
                  <h3 className="text-sm font-medium">Résumé par agent</h3>
                  {watch.perAgent.length === 0 ? (
                    <EmptyState message="Aucun agent supervisé." />
                  ) : (
                    <div className="overflow-x-auto">
                      <Table>
                        <TableHeader>
                          <TableRow>
                            <TableHead>Agent</TableHead>
                            <TableHead>Dernier événement</TableHead>
                            <TableHead className="w-32">Quand</TableHead>
                          </TableRow>
                        </TableHeader>
                        <TableBody>
                          {watch.perAgent.map((entry) => (
                            <TableRow key={entry.agent}>
                              <TableCell className="font-medium">{entry.agent}</TableCell>
                              <TableCell className="font-mono text-xs">
                                {entry.lastEvent.type}
                              </TableCell>
                              <TableCell
                                className="whitespace-nowrap text-muted-foreground"
                                title={entry.lastEvent.ts}
                              >
                                {relativeAgo(entry.lastEvent.ts)}
                              </TableCell>
                            </TableRow>
                          ))}
                        </TableBody>
                      </Table>
                    </div>
                  )}
                </section>
              </div>
            );
          }}
        </QueryState>
      </CardContent>
    </Card>
  );
}
