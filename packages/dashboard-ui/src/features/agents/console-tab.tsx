/**
 * Onglet « Console » d'un agent : le terminal de l'agent, en direct.
 *
 * Trois sources multiplexées par le serveur et distinguées ici par une
 * pastille : `host` (la sortie du process hôte, `state/host.log`), `session`
 * (ce que fait le process `claude` — outils, entrées masquées, résultats
 * tronqués, texte) et `journal` (la colonne vertébrale structurée :
 * `session.*`, `tool.*`, `approval.*`…).
 *
 * DEUX CHOIX QUI SE VOIENT À L'ÉCRAN :
 *
 *  - **le verrou « suivre »**. Une console qui défile toute seule est
 *    inutilisable dès qu'on veut lire une ligne : le défilement automatique
 *    s'arrête dès que l'opérateur remonte, et reprend quand il redescend au
 *    bas. C'est le comportement d'un terminal, pas d'un tableau de bord.
 *  - **filtrer n'est pas effacer**. Le filtre texte et le filtre de source
 *    cachent des lignes déjà reçues ; « Effacer » vide l'affichage local sans
 *    rien toucher sur le disque. Les deux sont réversibles, et aucun des deux
 *    ne supprime quoi que ce soit côté agent.
 *
 * TOLÉRANCE À UN SERVEUR ANCIEN : un 404 sur la route de flux n'est pas une
 * panne, c'est un hôte qui n'a pas encore ce lot. On le dit, et on ne
 * reconnecte pas en boucle contre un serveur qui n'aura jamais la route.
 */
import { useCallback, useEffect, useRef, useState } from 'react';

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
import { ApiError, apiEventStream, apiFetchBlob } from '@/api/client';
import { describeEvent } from '@/lib/describe-event';
import { usdText } from '@/lib/format';
import { cn } from '@/lib/utils';
import type { ConsoleEntry, ConsoleSource } from '@/api/types';

/** Lignes gardées en mémoire. Au-delà, les plus anciennes sortent. */
const MAX_LINES = 2000;

/** Reconnexion : 1 s, puis doublée à chaque échec, plafonnée. */
const RECONNECT_BASE_MS = 1000;
const RECONNECT_MAX_MS = 30_000;

const SOURCE_LABELS: Record<ConsoleSource, string> = {
  host: 'Hôte',
  session: 'Session',
  journal: 'Journal',
};

type Status = 'connecting' | 'live' | 'retrying' | 'unavailable';

/** La couleur d'une ligne vient de ce qu'elle est, pas de sa source. */
function lineClass(entry: ConsoleEntry): string {
  if (entry.kind === 'error' || entry.ok === false) return 'text-destructive';
  if (entry.kind.startsWith('approval.')) return 'text-warn-foreground';
  if (entry.kind === 'tool_use' || entry.kind === 'tool_result') return 'text-primary';
  if (entry.kind === 'notice') return 'text-muted-foreground italic';
  if (entry.source === 'journal') return 'text-muted-foreground';
  return 'text-foreground';
}

/**
 * Le texte affiché pour une ligne. Une ligne de journal passe par
 * `describeEvent` — la même phrase française que l'onglet Activité — plutôt
 * que par son JSON brut : les deux surfaces doivent raconter la même chose.
 */
function lineText(entry: ConsoleEntry): string {
  if (entry.source === 'journal') {
    const described = describeEvent(entry.kind, entry.text);
    const chips = described.chips.map((c) => `${c.key}=${String(c.value)}`).join(' ');
    return chips.length > 0 ? `${described.title} · ${chips}` : described.title;
  }
  const tool = entry.tool === undefined ? '' : `${entry.tool} `;
  return `${tool}${entry.text}`;
}

/** `12:04:37` — l'heure seule : une console tient sur une ligne étroite. */
function clockText(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? '--:--:--' : date.toLocaleTimeString('fr-FR');
}

export function ConsoleTab({ agent }: { agent: string }): JSX.Element {
  const [entries, setEntries] = useState<ConsoleEntry[]>([]);
  const [status, setStatus] = useState<Status>('connecting');
  const [message, setMessage] = useState<string | null>(null);
  const [paused, setPaused] = useState(false);
  const [follow, setFollow] = useState(true);
  const [source, setSource] = useState<ConsoleSource | ''>('');
  const [filter, setFilter] = useState('');
  const [downloading, setDownloading] = useState(false);

  const scrollRef = useRef<HTMLDivElement | null>(null);
  // `paused` est lu dans la boucle de flux, qui ne se remonte pas à chaque
  // rendu : une ref évite de couper puis rouvrir la connexion à chaque
  // pause/reprise, ce qui perdrait la position de reprise.
  const pausedRef = useRef(paused);
  useEffect(() => {
    pausedRef.current = paused;
  }, [paused]);

  /**
   * Le flux. Remonté quand l'agent ou la source changent, et pas autrement :
   * chaque remontée est une reconnexion, et une reconnexion à chaque frappe
   * dans le filtre serait une console qui ne tient jamais en place.
   */
  useEffect(() => {
    const controller = new AbortController();
    let lastEventId: string | undefined;
    let delay = RECONNECT_BASE_MS;
    let stopped = false;

    const run = async (): Promise<void> => {
      while (!stopped && !controller.signal.aborted) {
        try {
          setStatus((current) => (current === 'live' ? current : 'connecting'));
          await apiEventStream(`/api/agents/${encodeURIComponent(agent)}/console/stream`, {
            params: source === '' ? {} : { source },
            signal: controller.signal,
            lastEventId,
            onOpen: () => {
              setStatus('live');
              setMessage(null);
              delay = RECONNECT_BASE_MS;
            },
            onEvent: (data, id) => {
              if (id !== undefined) lastEventId = id;
              // En pause, on avance quand même le curseur : reprendre doit
              // rattraper la suite, pas rejouer ce qui a été ignoré.
              if (pausedRef.current) return;
              let entry: ConsoleEntry;
              try {
                entry = JSON.parse(data) as ConsoleEntry;
              } catch {
                return;
              }
              setEntries((current) => {
                const next = [...current, entry];
                return next.length > MAX_LINES ? next.slice(next.length - MAX_LINES) : next;
              });
            },
          });
          if (stopped || controller.signal.aborted) return;
        } catch (error) {
          if (stopped || controller.signal.aborted) return;
          // 404 : un hôte plus ancien, qui n'a pas ce lot. Rien à réessayer.
          if (error instanceof ApiError && error.status === 404) {
            setStatus('unavailable');
            setMessage('console indisponible sur ce serveur');
            return;
          }
          setStatus('retrying');
          setMessage(error instanceof Error ? error.message : 'flux interrompu');
        }
        if (stopped || controller.signal.aborted) return;
        await new Promise((resolve) => setTimeout(resolve, delay));
        delay = Math.min(delay * 2, RECONNECT_MAX_MS);
      }
    };

    void run();
    return () => {
      stopped = true;
      controller.abort();
    };
  }, [agent, source]);

  /** Coller au bas tant que l'opérateur n'a pas remonté lui-même. */
  useEffect(() => {
    if (!follow) return;
    const node = scrollRef.current;
    if (node !== null) node.scrollTop = node.scrollHeight;
  }, [entries, follow]);

  const onScroll = useCallback((): void => {
    const node = scrollRef.current;
    if (node === null) return;
    // 24 px de tolérance : « au bas » doit rester vrai quand une ligne arrive
    // pendant que le navigateur anime encore le défilement.
    setFollow(node.scrollHeight - node.scrollTop - node.clientHeight < 24);
  }, []);

  const needle = filter.trim().toLowerCase();
  const visible =
    needle.length === 0
      ? entries
      : entries.filter((entry) => lineText(entry).toLowerCase().includes(needle));

  // La session en cours, telle que le flux l'a vue : identifiant, modèle et
  // coût cumulé viennent des `session.usage` du journal.
  const sessionId = [...entries].reverse().find((e) => e.sessionId !== undefined)?.sessionId;
  const costUsd = entries.reduce((total, entry) => {
    if (entry.kind !== 'session.usage') return total;
    try {
      const data = JSON.parse(entry.text) as { costUsd?: unknown };
      return typeof data.costUsd === 'number' ? total + data.costUsd : total;
    } catch {
      return total;
    }
  }, 0);

  return (
    <Card>
      <CardHeader className="gap-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <CardTitle>Console</CardTitle>
          <StatusBadge status={status} paused={paused} />
        </div>
        <CardDescription>
          Ce que fait l'agent en direct : la sortie du process hôte, les outils et le texte de la
          session <code>claude</code>, et les événements du journal. Les lignes qui ressemblent à un
          justificatif sont masquées à la source.
        </CardDescription>
        {sessionId !== undefined ? (
          <p className="text-xs text-muted-foreground">
            Session <code className="font-mono">{sessionId.slice(0, 8)}</code>
            {costUsd > 0 ? <> · cumul {usdText(costUsd)}</> : null}
          </p>
        ) : null}
      </CardHeader>
      <CardContent className="space-y-3">
        <div className="flex flex-wrap items-end gap-2">
          <div className="grid gap-1.5">
            <Label htmlFor="console-source" className="text-xs">
              Source
            </Label>
            <Select
              value={source === '' ? 'all' : source}
              onValueChange={(next) => {
                setSource(next === 'all' ? '' : (next as ConsoleSource));
                setEntries([]);
              }}
            >
              <SelectTrigger id="console-source" className="h-8 w-32">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">toutes</SelectItem>
                <SelectItem value="host">{SOURCE_LABELS.host}</SelectItem>
                <SelectItem value="session">{SOURCE_LABELS.session}</SelectItem>
                <SelectItem value="journal">{SOURCE_LABELS.journal}</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <div className="grid min-w-40 flex-1 gap-1.5">
            <Label htmlFor="console-filter" className="text-xs">
              Filtre
            </Label>
            <Input
              id="console-filter"
              className="h-8"
              value={filter}
              onChange={(e) => {
                setFilter(e.target.value);
              }}
              placeholder="Filtrer les lignes…"
              aria-label="Filtrer les lignes de la console"
            />
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-8"
            data-testid="console-pause"
            onClick={() => {
              setPaused((current) => !current);
            }}
          >
            {paused ? 'Reprendre' : 'Pause'}
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-8"
            data-testid="console-clear"
            onClick={() => {
              setEntries([]);
            }}
          >
            Effacer
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-8"
            disabled={downloading}
            data-testid="console-download"
            onClick={() => {
              setDownloading(true);
              void apiFetchBlob(`/api/agents/${encodeURIComponent(agent)}/console/export`, {
                params: source === '' ? {} : { source },
              })
                .then((blob) => {
                  const url = URL.createObjectURL(blob);
                  const link = document.createElement('a');
                  link.href = url;
                  link.download = `console-${agent}.txt`;
                  link.click();
                  URL.revokeObjectURL(url);
                })
                .catch((error: unknown) => {
                  setMessage(error instanceof Error ? error.message : 'export impossible');
                })
                .finally(() => {
                  setDownloading(false);
                });
            }}
          >
            Télécharger
          </Button>
        </div>

        {message !== null ? (
          <p className="text-xs text-muted-foreground" role="status">
            {message}
          </p>
        ) : null}

        <div
          ref={scrollRef}
          onScroll={onScroll}
          data-testid="console-output"
          aria-label="Sortie de la console"
          className={cn(
            'h-[26rem] overflow-auto rounded-md border bg-muted/40 p-2',
            'font-mono text-xs leading-relaxed',
          )}
        >
          {visible.length === 0 ? (
            <p className="p-2 text-muted-foreground">
              {entries.length === 0
                ? 'Rien pour le moment. Les lignes arrivent dès que l’agent travaille.'
                : 'Aucune ligne ne correspond au filtre.'}
            </p>
          ) : (
            <ul className="space-y-0.5">
              {visible.map((entry, index) => (
                <li
                  key={`${entry.ts}-${String(index)}`}
                  data-testid="console-line"
                  className="flex gap-2 whitespace-pre-wrap break-words"
                >
                  <span className="shrink-0 text-muted-foreground">{clockText(entry.ts)}</span>
                  <span className="shrink-0 text-muted-foreground">
                    [{SOURCE_LABELS[entry.source]}]
                  </span>
                  <span className={cn('min-w-0 flex-1', lineClass(entry))}>{lineText(entry)}</span>
                </li>
              ))}
            </ul>
          )}
        </div>

        {!follow ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-8"
            onClick={() => {
              setFollow(true);
            }}
          >
            Reprendre le suivi
          </Button>
        ) : null}
      </CardContent>
    </Card>
  );
}

function StatusBadge({ status, paused }: { status: Status; paused: boolean }): JSX.Element {
  if (paused) return <Badge variant="warn">en pause</Badge>;
  switch (status) {
    case 'live':
      return <Badge variant="ok">en direct</Badge>;
    case 'connecting':
      return <Badge variant="outline">connexion…</Badge>;
    case 'retrying':
      return <Badge variant="warn">reconnexion…</Badge>;
    case 'unavailable':
      return <Badge variant="destructive">indisponible</Badge>;
  }
}
