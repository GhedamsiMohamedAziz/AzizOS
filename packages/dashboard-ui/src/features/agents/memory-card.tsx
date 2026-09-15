/**
 * Mémoire — recherche, filtre par portée, statistiques, détail d'une note et
 * actions humaines (écrire, modifier, épingler, oublier, consolider).
 * Mémoire v2 §8, complété par le lot « P1 produit » §4.
 *
 * LA TABLE MONTRE UNE LIGNE, LE PANNEAU MONTRE LA NOTE. Le contenu d'une note
 * est de la prose : tronqué dans une cellule il est illisible, et affiché en
 * entier il détruit la table. Cliquer la ligne ouvre donc un `Sheet` avec le
 * contenu complet, ses métadonnées (portée, clé, source, création, dernier
 * rappel) et les mêmes actions — les boutons de la ligne restent en place pour
 * l'usage rapide.
 *
 * UNE NOTE ÉCRITE À LA MAIN A `source: 'system'`, décidé côté serveur : ce
 * qu'un humain tape n'est pas ce que l'agent a appris, et c'est précisément à
 * quoi `source` sert dans le digest et la rétro.
 *
 * TOLÉRANT À UN SERVEUR PLUS ANCIEN, à dessein : `stats` et les colonnes
 * d'usage (rappels, dernier rappel, épinglé) sont optionnelles côté contrat,
 * donc un serveur d'avant la mémoire v2 renvoie simplement des lignes sans
 * elles — la table les affiche vides plutôt que de casser. Les actions, elles,
 * reçoivent un 404 de ce même serveur, que la couche mutation transforme déjà
 * en toast d'erreur : la carte reste utilisable en lecture seule.
 *
 * OUBLIER PASSE PAR UNE CONFIRMATION MODALE (Radix AlertDialog), jamais par
 * `confirm()` : la suppression est définitive et la boîte native n'est ni
 * stylable, ni testable, ni accessible au clavier de la même façon.
 */
import { useEffect, useState } from 'react';

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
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
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { Textarea } from '@/components/ui/textarea';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@/components/ui/sheet';
import { QueryState } from '@/components/states';
import { useMemory } from '@/api/queries';
import {
  useConsolidateMemory,
  useForgetMemory,
  useSetMemoryPinned,
  useUpsertMemoryNote,
} from '@/api/mutations';
import type { AdminMemoryEntry } from '@/api/types';
import { relativeAgo } from '@/lib/format';
import { Mutating } from '@/features/shell/session';
import { ADMIN_ONLY_REASON, usePermissions } from '@/features/shell/session';

/** Portées proposées au filtre. `team` lit la mémoire d'équipe partagée. */
const SCOPES = ['people', 'projects', 'tasks', 'lessons', 'team'] as const;

/** Valeur du filtre « toutes portées » : `Select` refuse une valeur vide. */
const ALL_SCOPES = 'all';

/** Une frappe ne doit pas valoir une requête : la recherche attend `delayMs`. */
function useDebouncedValue(value: string, delayMs: number): string {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => {
      setDebounced(value);
    }, delayMs);
    return () => {
      clearTimeout(timer);
    };
  }, [value, delayMs]);
  return debounced;
}

export function MemoryCard({ agent }: { agent: string }): JSX.Element {
  const [q, setQ] = useState('');
  const debouncedQ = useDebouncedValue(q, 300);
  const [scope, setScope] = useState<string>(ALL_SCOPES);
  const [sort, setSort] = useState<'recent' | 'recalled'>('recent');
  const [pendingForget, setPendingForget] = useState<AdminMemoryEntry | null>(null);
  const [detail, setDetail] = useState<AdminMemoryEntry | null>(null);
  const [draft, setDraft] = useState('');
  const [creating, setCreating] = useState(false);
  const [newScope, setNewScope] = useState<string>('lessons');
  const [newKey, setNewKey] = useState('');
  const [newContent, setNewContent] = useState('');

  const query = useMemory(agent, debouncedQ, 50, scope === ALL_SCOPES ? undefined : scope, sort);
  const forgetMemory = useForgetMemory();
  const setPinned = useSetMemoryPinned();
  const consolidate = useConsolidateMemory();
  const canConsolidate = usePermissions().consolidateMemory;
  const upsertNote = useUpsertMemoryNote();

  // The sheet edits a COPY: the table refetches every time a mutation lands,
  // and rebinding the textarea to the refreshed row mid-edit would discard
  // whatever the operator had typed.
  const openDetail = (entry: AdminMemoryEntry): void => {
    setDetail(entry);
    setDraft(entry.content);
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle>Mémoire</CardTitle>
        <CardDescription>
          Une note épinglée passe en tête du digest et ne peut plus être oubliée par l'agent.
          Consolider fusionne les doublons et évince au-delà du plafond par portée.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="flex flex-wrap items-end gap-3">
          <div className="grid gap-2 sm:max-w-sm sm:flex-1">
            <Label htmlFor="memory-search">Recherche</Label>
            <Input
              id="memory-search"
              value={q}
              onChange={(e) => {
                setQ(e.target.value);
              }}
            />
          </div>
          <div className="grid gap-2">
            <Label htmlFor="memory-scope">Portée</Label>
            <Select
              value={scope}
              onValueChange={(value) => {
                setScope(value);
              }}
            >
              <SelectTrigger id="memory-scope" className="w-40">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={ALL_SCOPES}>toutes</SelectItem>
                {SCOPES.map((value) => (
                  <SelectItem key={value} value={value}>
                    {value}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="grid gap-2">
            <Label htmlFor="memory-sort">Tri</Label>
            <Select
              value={sort}
              onValueChange={(value) => {
                setSort(value === 'recalled' ? 'recalled' : 'recent');
              }}
            >
              <SelectTrigger id="memory-sort" className="w-44">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="recent">plus récentes</SelectItem>
                <SelectItem value="recalled">plus rappelées</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <Mutating>
            {/* Consolidation merges and evicts entries in the SHARED team
                memory every agent reads: admin-only, server-enforced. */}
            <Button
              type="button"
              variant="outline"
              data-testid="memory-consolidate"
              disabled={consolidate.isPending || !canConsolidate}
              title={canConsolidate ? undefined : ADMIN_ONLY_REASON}
              onClick={() => {
                consolidate.mutate({ agent });
              }}
            >
              Consolider
            </Button>
          </Mutating>
          <Button
            type="button"
            data-testid="memory-new"
            onClick={() => {
              setNewScope(scope === ALL_SCOPES ? 'lessons' : scope);
              setNewKey('');
              setNewContent('');
              setCreating(true);
            }}
          >
            Nouvelle note
          </Button>
        </div>

        {query.data?.stats !== undefined && query.data.stats.length > 0 ? (
          <div className="flex flex-wrap gap-2 text-xs" data-testid="memory-stats">
            {query.data.stats.map((row) => (
              <Badge key={row.scope} variant="outline">
                {row.scope} · {row.count} note(s) · {row.pinned} épinglée(s) ·{' '}
                {relativeAgo(row.lastUpdatedAt)}
              </Badge>
            ))}
          </div>
        ) : null}

        <QueryState
          isLoading={query.isLoading}
          error={query.error}
          data={query.data}
          errorLabel="Impossible de lire la mémoire"
          emptyMessage="Aucune entrée de mémoire."
          isEmpty={(data) => data.entries.length === 0}
        >
          {(data) => (
            <div className="overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Portée</TableHead>
                    <TableHead>Clé</TableHead>
                    <TableHead>Contenu</TableHead>
                    <TableHead>Rappels</TableHead>
                    <TableHead>Dernier rappel</TableHead>
                    <TableHead>Mise à jour</TableHead>
                    <TableHead>Actions</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {data.entries.map((entry) => (
                    <TableRow key={`${entry.scope}:${entry.key}`} data-testid="memory-row">
                      <TableCell>{entry.scope}</TableCell>
                      <TableCell className="font-mono text-xs">
                        {entry.pinned === true ? (
                          <Badge variant="ok" className="mr-1">
                            épinglée
                          </Badge>
                        ) : null}
                        {entry.key}
                      </TableCell>
                      <TableCell className="max-w-[24rem] p-0">
                        <button
                          type="button"
                          data-testid="memory-open-detail"
                          title={entry.content}
                          className="block w-full truncate px-4 py-2 text-left underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                          onClick={() => {
                            openDetail(entry);
                          }}
                        >
                          {entry.content}
                        </button>
                      </TableCell>
                      <TableCell>{entry.recallCount ?? 0}</TableCell>
                      <TableCell className="text-muted-foreground">
                        {entry.lastRecalledAt == null ? '—' : relativeAgo(entry.lastRecalledAt)}
                      </TableCell>
                      <TableCell className="text-muted-foreground">
                        {relativeAgo(entry.updatedAt)}
                      </TableCell>
                      <TableCell>
                        <div className="flex gap-2">
                          <Mutating>
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              data-testid={`memory-pin-${entry.scope}-${entry.key}`}
                              disabled={setPinned.isPending}
                              onClick={() => {
                                setPinned.mutate({
                                  agent,
                                  scope: entry.scope,
                                  key: entry.key,
                                  pinned: entry.pinned !== true,
                                });
                              }}
                            >
                              {entry.pinned === true ? 'Désépingler' : 'Épingler'}
                            </Button>
                          </Mutating>
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            data-testid={`memory-forget-${entry.scope}-${entry.key}`}
                            onClick={() => {
                              setPendingForget(entry);
                            }}
                          >
                            Oublier
                          </Button>
                        </div>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
        </QueryState>
      </CardContent>

      <Sheet
        open={detail !== null}
        onOpenChange={(open) => {
          if (!open) setDetail(null);
        }}
      >
        <SheetContent className="w-full overflow-y-auto sm:max-w-xl" data-testid="memory-sheet">
          {detail === null ? null : (
            <>
              <SheetHeader>
                <SheetTitle className="font-mono text-base">
                  {detail.scope}/{detail.key}
                </SheetTitle>
                <SheetDescription>
                  {detail.pinned === true ? 'Épinglée · ' : ''}
                  source {detail.source ?? '—'} · créée{' '}
                  {detail.createdAt === undefined ? '—' : relativeAgo(detail.createdAt)} · mise à
                  jour {relativeAgo(detail.updatedAt)}
                </SheetDescription>
              </SheetHeader>

              <div className="mt-4 space-y-4">
                <div className="flex flex-wrap gap-2 text-xs">
                  <Badge variant="outline">{detail.recallCount ?? 0} rappel(s)</Badge>
                  <Badge variant="outline">
                    dernier rappel :{' '}
                    {detail.lastRecalledAt == null ? '—' : relativeAgo(detail.lastRecalledAt)}
                  </Badge>
                </div>

                <div className="grid gap-2">
                  <Label htmlFor="memory-detail-content">Contenu</Label>
                  <Textarea
                    id="memory-detail-content"
                    data-testid="memory-detail-content"
                    className="min-h-48"
                    value={draft}
                    onChange={(e) => {
                      setDraft(e.target.value);
                    }}
                  />
                </div>

                <div className="flex flex-wrap gap-2">
                  <Mutating>
                    <Button
                      type="button"
                      data-testid="memory-detail-save"
                      disabled={
                        upsertNote.isPending || draft.trim() === '' || draft === detail.content
                      }
                      onClick={() => {
                        upsertNote.mutate(
                          { agent, scope: detail.scope, key: detail.key, content: draft },
                          { onSuccess: () => setDetail({ ...detail, content: draft }) },
                        );
                      }}
                    >
                      Modifier
                    </Button>
                  </Mutating>
                  <Mutating>
                    <Button
                      type="button"
                      variant="outline"
                      data-testid="memory-detail-pin"
                      disabled={setPinned.isPending}
                      onClick={() => {
                        const pinned = detail.pinned !== true;
                        setPinned.mutate(
                          { agent, scope: detail.scope, key: detail.key, pinned },
                          { onSuccess: () => setDetail({ ...detail, pinned }) },
                        );
                      }}
                    >
                      {detail.pinned === true ? 'Désépingler' : 'Épingler'}
                    </Button>
                  </Mutating>
                  <Button
                    type="button"
                    variant="ghost"
                    className="text-destructive"
                    data-testid="memory-detail-forget"
                    onClick={() => {
                      setPendingForget(detail);
                    }}
                  >
                    Oublier
                  </Button>
                </div>
              </div>
            </>
          )}
        </SheetContent>
      </Sheet>

      <Dialog
        open={creating}
        onOpenChange={(open) => {
          if (!open) setCreating(false);
        }}
      >
        <DialogContent data-testid="memory-new-dialog">
          <DialogHeader>
            <DialogTitle>Nouvelle note</DialogTitle>
            <DialogDescription>
              Écrite comme <code className="font-mono">system</code> : ce qu’un humain saisit n’est
              pas ce que l’agent a appris. Une clé déjà présente est remplacée.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <div className="grid gap-2">
              <Label htmlFor="memory-new-scope">Portée</Label>
              <Select value={newScope} onValueChange={setNewScope}>
                <SelectTrigger id="memory-new-scope">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {SCOPES.map((value) => (
                    <SelectItem key={value} value={value}>
                      {value}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="grid gap-2">
              <Label htmlFor="memory-new-key">Clé</Label>
              <Input
                id="memory-new-key"
                data-testid="memory-new-key"
                value={newKey}
                onChange={(e) => {
                  setNewKey(e.target.value);
                }}
              />
            </div>
            <div className="grid gap-2">
              <Label htmlFor="memory-new-content">Contenu</Label>
              <Textarea
                id="memory-new-content"
                data-testid="memory-new-content"
                className="min-h-32"
                value={newContent}
                onChange={(e) => {
                  setNewContent(e.target.value);
                }}
              />
            </div>
          </div>
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={() => setCreating(false)}>
              Annuler
            </Button>
            <Mutating>
              <Button
                type="button"
                data-testid="memory-new-save"
                disabled={upsertNote.isPending || newKey.trim() === '' || newContent.trim() === ''}
                onClick={() => {
                  upsertNote.mutate(
                    { agent, scope: newScope, key: newKey.trim(), content: newContent },
                    { onSuccess: () => setCreating(false) },
                  );
                }}
              >
                Enregistrer
              </Button>
            </Mutating>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <AlertDialog
        open={pendingForget !== null}
        onOpenChange={(open) => {
          if (!open) setPendingForget(null);
        }}
      >
        <AlertDialogContent data-testid="memory-forget-dialog">
          <AlertDialogHeader>
            <AlertDialogTitle>Oublier cette note ?</AlertDialogTitle>
            <AlertDialogDescription>
              {pendingForget === null
                ? ''
                : `« ${pendingForget.scope}/${pendingForget.key} » sera supprimée définitivement. Une note épinglée doit d'abord être désépinglée.`}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Annuler</AlertDialogCancel>
            <AlertDialogAction
              data-testid="memory-forget-confirm"
              onClick={() => {
                const entry = pendingForget;
                setPendingForget(null);
                if (entry !== null) {
                  forgetMemory.mutate({ agent, scope: entry.scope, key: entry.key });
                  // The sheet, if it was open on this note, is now looking at
                  // something that no longer exists.
                  if (detail !== null && detail.scope === entry.scope && detail.key === entry.key) {
                    setDetail(null);
                  }
                }
              }}
            >
              Oublier
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Card>
  );
}
