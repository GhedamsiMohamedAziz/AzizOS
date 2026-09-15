/**
 * Journal d’audit — every administration mutation, readable at last.
 *
 * The trail used to have no read route on the argument that exposing it
 * through the surface it audits would make it forgeable from the inside. Only
 * half of that held up: a trail nobody reads is a trail nobody checks. So the
 * READ is here, and the tamper question is answered explicitly instead of
 * being dodged — the server re-verifies every row's hash and HMAC on the way
 * out, and `chainOk` drives the badge at the top of this card. A red badge is
 * the one thing on this page that means "someone edited the file on disk".
 *
 * EXPORT GOES THROUGH THE ROUTE, not through a client-side blob: what lands on
 * disk must be the full filtered set, not whatever the table happened to have
 * paged in. `window.open` on the same origin carries no token — the API
 * client sends it as a header — so the export link authenticates the way every
 * other request does, by fetching it and handing the browser the bytes.
 */
import { useState } from 'react';
import { Download, ShieldAlert, ShieldCheck } from 'lucide-react';
import { toast } from 'sonner';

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
import { apiFetchBlob } from '@/api/client';
import { useAudit } from '@/api/queries';
import { relativeAgo } from '@/lib/format';

const PAGE_SIZE = 50;

export function AuditCard(): JSX.Element {
  const [offset, setOffset] = useState(0);
  const [actor, setActor] = useState('');
  const [action, setAction] = useState('');
  const [agent, setAgent] = useState('');
  const [since, setSince] = useState('');
  const [exporting, setExporting] = useState(false);

  const filters = { limit: PAGE_SIZE, offset, actor, action, agent, since };
  const query = useAudit(filters);

  /** Any filter change invalidates the current page number. */
  const onFilter = (set: (value: string) => void) => (value: string) => {
    set(value);
    setOffset(0);
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          Journal d’audit
          {query.data !== undefined ? (
            query.data.chainOk ? (
              <Badge variant="outline" className="gap-1">
                <ShieldCheck className="h-3 w-3" aria-hidden="true" />
                chaîne vérifiée
              </Badge>
            ) : (
              <Badge variant="destructive" className="gap-1">
                <ShieldAlert className="h-3 w-3" aria-hidden="true" />
                chaîne rompue
                {query.data.chainBrokenAtSeq !== undefined
                  ? ` (seq ${String(query.data.chainBrokenAtSeq)})`
                  : ''}
              </Badge>
            )
          ) : null}
        </CardTitle>
        <CardDescription>
          Chaque mutation d’administration, la plus récente d’abord — y compris celles qui ont été
          refusées. Chaque ligne est vérifiée (hash + HMAC) à la lecture.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="flex flex-wrap items-end gap-3">
          <div className="grid gap-1.5">
            <Label htmlFor="audit-action" className="text-xs">
              Action
            </Label>
            <Input
              id="audit-action"
              className="h-8 w-44"
              placeholder="deploy, persona.updated…"
              value={action}
              onChange={(e) => onFilter(setAction)(e.target.value)}
            />
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="audit-agent" className="text-xs">
              Agent
            </Label>
            <Input
              id="audit-agent"
              className="h-8 w-36"
              value={agent}
              onChange={(e) => onFilter(setAgent)(e.target.value)}
            />
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="audit-actor" className="text-xs">
              Auteur
            </Label>
            <Input
              id="audit-actor"
              className="h-8 w-40"
              placeholder="dashboard-admin"
              value={actor}
              onChange={(e) => onFilter(setActor)(e.target.value)}
            />
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="audit-since" className="text-xs">
              Depuis (ISO-8601)
            </Label>
            <Input
              id="audit-since"
              className="h-8 w-52"
              placeholder="2026-09-01T00:00:00Z"
              value={since}
              onChange={(e) => onFilter(setSince)(e.target.value)}
            />
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            data-testid="audit-export"
            disabled={exporting}
            onClick={() => {
              setExporting(true);
              void apiFetchBlob('/api/admin/audit', {
                params: {
                  format: 'ndjson',
                  actor: actor.length > 0 ? actor : undefined,
                  action: action.length > 0 ? action : undefined,
                  agent: agent.length > 0 ? agent : undefined,
                  since: since.length > 0 ? since : undefined,
                },
              })
                .then((blob) => {
                  const url = URL.createObjectURL(blob);
                  const link = document.createElement('a');
                  link.href = url;
                  link.download = 'admin-audit.ndjson';
                  link.click();
                  URL.revokeObjectURL(url);
                })
                .catch((error: unknown) => {
                  toast.error(error instanceof Error ? error.message : 'export impossible');
                })
                .finally(() => setExporting(false));
            }}
          >
            <Download className="mr-1.5 h-4 w-4" aria-hidden="true" />
            Exporter NDJSON
          </Button>
        </div>

        <QueryState
          isLoading={query.isLoading}
          error={query.error}
          data={query.data}
          errorLabel="Impossible de lire le journal d’audit"
          emptyMessage="Aucune action d’administration."
          isEmpty={(data) => data.entries.length === 0 && data.total === 0}
          rows={6}
        >
          {(data) => (
            <div className="space-y-3">
              {data.truncated ? (
                <p className="text-xs text-muted-foreground">
                  Lecture bornée : le début du journal n’a pas été lu, les entrées les plus
                  anciennes ne sont pas listées.
                </p>
              ) : null}
              {data.entries.length === 0 ? (
                <EmptyState message="Aucune entrée pour ces filtres." />
              ) : (
                <div className="overflow-x-auto">
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead className="w-32">Quand</TableHead>
                        <TableHead className="w-28">Acteur</TableHead>
                        <TableHead className="w-48">Action</TableHead>
                        <TableHead className="w-32">Cible</TableHead>
                        <TableHead className="w-24">Résultat</TableHead>
                        <TableHead>Extrait</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {data.entries.map((entry) => (
                        <TableRow key={`${String(entry.seq)}|${entry.ts}`} data-testid="audit-row">
                          <TableCell
                            className="whitespace-nowrap text-muted-foreground"
                            title={entry.ts}
                          >
                            {relativeAgo(entry.ts)}
                          </TableCell>
                          {/* Which HUMAN asked for it. A line written before
                              per-user tokens existed carries no actor, and says
                              so rather than guessing. */}
                          <TableCell className="font-mono text-xs" data-testid="audit-principal">
                            {entry.principal ?? '—'}
                          </TableCell>
                          <TableCell className="font-mono text-xs">{entry.action}</TableCell>
                          <TableCell className="text-sm">{entry.agent}</TableCell>
                          <TableCell>
                            {entry.refused ? (
                              <Badge variant="destructive">refusé</Badge>
                            ) : (
                              <Badge variant="outline">ok</Badge>
                            )}
                          </TableCell>
                          <TableCell className="max-w-md break-words font-mono text-xs text-muted-foreground">
                            {entry.reason !== undefined ? `${entry.reason} · ` : ''}
                            {entry.excerpt}
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
              )}
              <div className="flex items-center justify-between gap-3 text-sm text-muted-foreground">
                <span className="tabular-nums">
                  {data.total === 0
                    ? '0'
                    : `${String(data.offset + 1)}–${String(
                        Math.min(data.offset + data.entries.length, data.total),
                      )}`}{' '}
                  sur {String(data.total)}
                </span>
                <div className="flex gap-2">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={data.offset === 0}
                    onClick={() => setOffset(Math.max(0, offset - PAGE_SIZE))}
                  >
                    Précédent
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    data-testid="audit-next"
                    disabled={data.offset + data.entries.length >= data.total}
                    onClick={() => setOffset(offset + PAGE_SIZE)}
                  >
                    Suivant
                  </Button>
                </div>
              </div>
            </div>
          )}
        </QueryState>
      </CardContent>
    </Card>
  );
}
