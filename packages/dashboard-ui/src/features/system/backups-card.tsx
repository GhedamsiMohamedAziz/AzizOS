/**
 * Sauvegardes — the read half of ADR-0011, plus exactly one button.
 *
 * WHY THERE IS NO « RESTAURER » AND NO « METTRE À JOUR » HERE, and why the
 * card says so on screen rather than only in a comment:
 *
 *  - a restore REPLACES whole directories and requires the fleet to be
 *    stopped. A remote button depends on whoever clicks it having already
 *    stopped the right things — a condition a web page can neither verify
 *    reliably nor enforce.
 *  - an upgrade stops and restarts every host, the supervisor included, and
 *    can fail halfway. The page that launched it is served by a process the
 *    operation can make disappear: precisely when the operator most needs to
 *    see what is happening, there is nothing left to look at.
 *  - both need machine access when they fail. Offering remote triggering
 *    without remote recovery is a trap.
 *
 * The single mutating action, « Sauvegarder maintenant », goes through an
 * AlertDialog because an unencrypted archive is a copy of every secret the
 * fleet holds — the confirmation is where that sentence belongs.
 */
import { useState } from 'react';
import { HardDriveDownload, ShieldCheck, ShieldAlert } from 'lucide-react';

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
import { QueryState } from '@/components/states';
import { useCreateBackup, useVerifyBackup } from '@/api/mutations';
import { useBackups } from '@/api/queries';
import { usePermissions } from '@/features/shell/session';
import { relativeAgo } from '@/lib/format';

/** Human-readable size. Mirrors the CLI's own `formatBytes`, deliberately. */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${String(bytes)} o`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} Kio`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} Mio`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} Gio`;
}

export function BackupsCard(): JSX.Element | null {
  const permissions = usePermissions();
  const allowed = permissions.manageBackups === true;
  const query = useBackups(allowed);
  const create = useCreateBackup();
  const verify = useVerifyBackup();
  const [confirming, setConfirming] = useState(false);

  // Admin-only in BOTH directions: the listing names absolute paths and says
  // which archives are unencrypted, i.e. exactly where the fleet's secrets lie
  // in clear. For anybody else the card simply is not there.
  if (!allowed) return null;

  return (
    <Card>
      <CardHeader>
        <CardTitle>Sauvegardes</CardTitle>
        <CardDescription>
          Archives vérifiables de <code className="font-mono">$AZIZ_HOME</code>. La restauration et
          la mise à jour se font <strong>au terminal</strong>, jamais d’ici — voir le RUNBOOK,
          section « Sauvegarde et restauration ».
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <QueryState
          isLoading={query.isLoading}
          error={query.error}
          data={query.data}
          errorLabel="Impossible de lire les sauvegardes"
          emptyMessage="Aucune sauvegarde."
        >
          {(data) => (
            <>
              <div className="rounded-md border p-3 text-sm">
                <p className="font-medium">Planification</p>
                {data.schedule.error !== undefined ? (
                  <p className="mt-1 text-xs text-destructive">
                    bloc <code className="font-mono">backup:</code> ignoré : {data.schedule.error}
                  </p>
                ) : data.schedule.configured ? (
                  <p className="mt-1 text-xs text-muted-foreground">
                    <code className="font-mono">{data.schedule.cron}</code>
                    {data.schedule.timezone !== undefined ? ` (${data.schedule.timezone})` : ''} ·
                    rétention {String(data.schedule.keep ?? 0)} · vers{' '}
                    <code className="font-mono">{data.schedule.out}</code> ·{' '}
                    {data.schedule.encrypted === true ? 'chiffrée (age)' : 'EN CLAIR'}
                  </p>
                ) : (
                  <p className="mt-1 text-xs text-muted-foreground">
                    Aucune sauvegarde planifiée. Ajoutez un bloc{' '}
                    <code className="font-mono">backup:</code> à{' '}
                    <code className="font-mono">config.json</code> — <code>aziz watch</code>{' '}
                    l’exécutera.
                  </p>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <Button
                  size="sm"
                  onClick={() => setConfirming(true)}
                  disabled={create.isPending}
                  data-testid="backup-now"
                >
                  <HardDriveDownload className="mr-1.5 h-4 w-4" />
                  Sauvegarder maintenant
                </Button>
                <span className="text-xs text-muted-foreground">
                  vers <code className="font-mono">{data.outDir}</code>
                </span>
              </div>

              {data.archives.length === 0 ? (
                <p className="text-sm text-muted-foreground">Aucune archive dans ce répertoire.</p>
              ) : (
                <ul className="space-y-2">
                  {data.archives.map((archive) => (
                    <li
                      key={archive.path}
                      className="flex flex-wrap items-center gap-3 rounded-md border p-2.5"
                    >
                      <span className="min-w-0 flex-1">
                        <span className="block truncate font-mono text-xs" title={archive.path}>
                          {archive.name}
                        </span>
                        <span className="text-xs text-muted-foreground">
                          {archive.createdAt === null
                            ? 'date inconnue'
                            : `il y a ${relativeAgo(archive.createdAt)}`}{' '}
                          · {formatBytes(archive.bytes)} · {String(archive.files)} fichier(s)
                          {archive.azizVersion === null ? '' : ` · aziz ${archive.azizVersion}`}
                        </span>
                      </span>
                      {archive.encrypted ? (
                        <Badge variant="ok">
                          <ShieldCheck className="mr-1 h-3 w-3" />
                          chiffrée
                        </Badge>
                      ) : (
                        <Badge variant="destructive" title="Contient les clés age des coffres">
                          <ShieldAlert className="mr-1 h-3 w-3" />
                          en clair
                        </Badge>
                      )}
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={verify.isPending}
                        onClick={() => verify.mutate({ path: archive.path })}
                      >
                        Vérifier
                      </Button>
                    </li>
                  ))}
                </ul>
              )}

              <p className="text-xs text-muted-foreground">
                Une archive non chiffrée contient les clés age des coffres, donc{' '}
                <strong>tous les secrets de la flotte en clair</strong>. Configurez{' '}
                <code className="font-mono">backup.encrypt_to</code> dans{' '}
                <code className="font-mono">config.json</code>.
              </p>
            </>
          )}
        </QueryState>
      </CardContent>

      <AlertDialog open={confirming} onOpenChange={(open) => !open && setConfirming(false)}>
        <AlertDialogContent data-testid="backup-confirm">
          <AlertDialogHeader>
            <AlertDialogTitle>Créer une sauvegarde maintenant ?</AlertDialogTitle>
            <AlertDialogDescription>
              L’archive est écrite dans le répertoire configuré, sans rien arrêter. Si{' '}
              <code className="font-mono">backup.encrypt_to</code> n’est pas renseigné, elle
              contiendra{' '}
              <strong>les clés age des coffres — tous les secrets de la flotte, en clair</strong>.
              Traitez le fichier comme un secret.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Annuler</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                setConfirming(false);
                create.mutate({});
              }}
            >
              Sauvegarder
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Card>
  );
}
