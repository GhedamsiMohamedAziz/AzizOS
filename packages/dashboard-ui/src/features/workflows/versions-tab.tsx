/**
 * Onglet « Versions » : l'historique de la définition, et ce qu'une
 * restauration changerait.
 *
 * SAME MECHANIC AS THE SYSTEM PROMPT'S HISTORY, on purpose (plan §4: « même
 * mécanique que les versions de prompt »). The diff compares the archived
 * version against the CURRENT file rather than against its neighbour, because
 * the operator's question in front of a Restaurer button is « qu'est-ce que
 * ça changerait maintenant ? », not « qu'est-ce qui avait changé ce jour-là ».
 *
 * HISTORY IS APPEND-ONLY. Restoring re-saves the old text as a NEW version,
 * so the current state stays restorable too and the trail is never rewritten.
 */
import { useEffect, useMemo, useState } from 'react';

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
import { ScrollArea } from '@/components/ui/scroll-area';
import { EmptyState, ErrorState, LoadingRows, QueryState } from '@/components/states';
import { useRestoreWorkflowVersion } from '@/api/mutations';
import { useWorkflowDiff, useWorkflowVersions } from '@/api/queries';
import { relativeAgo } from '@/lib/format';
import { usePermissions } from '@/features/shell/session';
import type { AdminDiffBlock } from '@/api/types';
import { isMissingRoute, UnavailableCard } from './common';
import { instantText } from './labels';

/** A unified diff, coloured. Shared shape with the persona history's block. */
function DiffView({ block }: { block: AdminDiffBlock }): JSX.Element {
  if (block.tooLarge) {
    return (
      <p className="text-sm text-muted-foreground">
        Définition trop volumineuse pour être comparée ligne à ligne.
      </p>
    );
  }
  const changed = block.lines.filter((line) => line.kind !== 'keep');
  if (changed.length === 0) {
    return <p className="text-sm text-muted-foreground">Identique à la version actuelle.</p>;
  }
  return (
    <ScrollArea className="max-h-96 rounded-md border">
      <pre className="p-2 font-mono text-xs leading-relaxed" data-testid="workflow-version-diff">
        {block.lines.map((line, index) => (
          <div
            key={index}
            className={
              line.kind === 'add'
                ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                : line.kind === 'remove'
                  ? 'bg-destructive/15 text-destructive'
                  : 'text-muted-foreground'
            }
          >
            {line.kind === 'add' ? '+' : line.kind === 'remove' ? '−' : ' '} {line.text}
          </div>
        ))}
      </pre>
    </ScrollArea>
  );
}

export function VersionsTab({ name }: { name: string }): JSX.Element {
  const history = useWorkflowVersions(name);
  const restore = useRestoreWorkflowVersion();
  const canAdmin = usePermissions().editDenyRules;
  const [selected, setSelected] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);

  const versions = useMemo(() => history.data?.versions ?? [], [history.data]);
  // A version evicted past the cap (or a different workflow) must not leave
  // the diff pane pointing at nothing.
  useEffect(() => {
    if (selected !== null && !versions.some((version) => version.at === selected)) {
      setSelected(null);
    }
  }, [selected, versions]);
  useEffect(() => {
    setSelected(null);
  }, [name]);

  const diff = useWorkflowDiff(name, selected ?? undefined);

  if (history.isLoading) return <LoadingRows rows={4} />;
  if (history.error !== null) {
    return isMissingRoute(history.error) ? (
      <UnavailableCard what="L’historique des définitions" />
    ) : (
      <ErrorState error={history.error} label="Historique indisponible" />
    );
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Versions</CardTitle>
        <CardDescription>
          Les {String(history.data?.cap ?? 0)} dernières versions, la plus récente d’abord. La
          comparaison se fait contre la définition actuelle.
        </CardDescription>
      </CardHeader>
      <CardContent>
        {versions.length === 0 ? (
          <EmptyState message="Aucune version archivée : cette définition n’a jamais été modifiée depuis son installation." />
        ) : (
          <div className="grid gap-4 md:grid-cols-[16rem_1fr]">
            <ul className="space-y-1" data-testid="workflow-version-list">
              {versions.map((version) => (
                <li key={version.at}>
                  <button
                    type="button"
                    data-testid="workflow-version"
                    onClick={() => {
                      setSelected(version.at);
                    }}
                    className={`w-full rounded-md border p-2 text-left text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                      selected === version.at ? 'border-primary bg-muted/60' : 'hover:bg-muted/40'
                    }`}
                  >
                    <span className="block font-medium" title={instantText(version.at)}>
                      {relativeAgo(version.at)}
                    </span>
                    <span className="block text-xs text-muted-foreground">
                      {version.lines} ligne(s) · {version.bytes} octets
                    </span>
                  </button>
                </li>
              ))}
            </ul>

            <div className="min-w-0 space-y-3">
              {selected === null ? (
                <EmptyState message="Choisissez une version pour voir ce qu’elle changerait." />
              ) : (
                <QueryState
                  isLoading={diff.isLoading}
                  error={diff.error}
                  data={diff.data}
                  errorLabel="Impossible de calculer la différence"
                  emptyMessage="Aucune différence."
                  rows={4}
                >
                  {(data) => (
                    <div className="space-y-3">
                      <div className="flex flex-wrap items-center gap-2">
                        <Badge variant="outline">version → actuelle</Badge>
                        <span className="text-xs tabular-nums text-muted-foreground">
                          +{data.yaml.added} / −{data.yaml.removed}
                        </span>
                        {canAdmin ? (
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            data-testid="workflow-version-restore"
                            disabled={restore.isPending}
                            onClick={() => {
                              setConfirming(selected);
                            }}
                          >
                            Restaurer
                          </Button>
                        ) : null}
                      </div>
                      <DiffView block={data.yaml} />
                    </div>
                  )}
                </QueryState>
              )}
            </div>
          </div>
        )}
      </CardContent>

      <AlertDialog
        open={confirming !== null}
        onOpenChange={(open) => {
          if (!open) setConfirming(null);
        }}
      >
        <AlertDialogContent data-testid="workflow-restore-dialog">
          <AlertDialogHeader>
            <AlertDialogTitle>Restaurer cette version ?</AlertDialogTitle>
            <AlertDialogDescription>
              La définition actuelle sera remplacée par celle-ci — et enregistrée comme une NOUVELLE
              version, donc rien n’est perdu : l’état actuel restera restaurable. Si le workflow est
              activé, les prochains runs utiliseront cette version.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Annuler</AlertDialogCancel>
            <AlertDialogAction
              data-testid="workflow-restore-confirm"
              onClick={() => {
                const at = confirming;
                setConfirming(null);
                if (at !== null) restore.mutate({ name, at });
              }}
            >
              Restaurer
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Card>
  );
}
