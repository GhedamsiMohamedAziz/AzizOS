/**
 * Utilisateurs — who may open this dashboard, and with which role.
 *
 * ADMIN-ONLY, and not merely hidden: `GET /api/admin/users` itself requires
 * `admin`, so an operator who guesses the route still gets a 403. The card is
 * simply not rendered for anybody else, because a list of every human with
 * access is exactly the sort of thing that should not leak to a viewer.
 *
 * THE TOKEN IS SHOWN ONCE. Creating an account (and rotating a token) is the
 * only moment the clear token exists outside the browser that will use it: the
 * server stores a SHA-256 and can never produce it again. So the invitation
 * link stays on screen, in its own panel, until the admin dismisses it — a
 * toast that fades after four seconds would lose it.
 */
import { useState } from 'react';
import { Copy, KeyRound, ShieldOff, ShieldCheck, UserPlus } from 'lucide-react';
import { toast } from 'sonner';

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
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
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
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { QueryState } from '@/components/states';
import { useUsers } from '@/api/queries';
import {
  useCreateUser,
  useRotateUserToken,
  useSetUserDisabled,
  useSetUserRole,
} from '@/api/mutations';
import type { AdminDashboardUser, DashboardRole } from '@/api/types';
import { ROLE_LABELS, useSession } from '@/features/shell/session';
import { relativeAgo } from '@/lib/format';

const ROLES: DashboardRole[] = ['viewer', 'operator', 'admin'];

/** The invitation link an admin hands over, built from the one-time token. */
function invitationUrl(token: string): string {
  return `${window.location.origin}/?token=${encodeURIComponent(token)}`;
}

function copy(text: string): void {
  // `navigator.clipboard` is unavailable on an insecure origin or a
  // locked-down browser; the link is on screen either way, so a failure is a
  // toast, not a dead end.
  navigator.clipboard.writeText(text).then(
    () => toast.success('lien copié'),
    () => toast.error('copie impossible — sélectionnez le lien à la main'),
  );
}

/** The one-time token panel, shared by an invitation and a rotation. */
function OneTimeToken({
  title,
  token,
  onDismiss,
}: {
  title: string;
  token: string;
  onDismiss: () => void;
}): JSX.Element {
  const url = invitationUrl(token);
  return (
    <div
      className="space-y-2 rounded-md border border-warn/40 bg-warn/10 p-3"
      data-testid="user-token-panel"
    >
      <p className="text-sm font-medium">{title} — affiché une seule fois.</p>
      <pre
        data-testid="user-token-url"
        className="overflow-x-auto rounded-md border bg-background p-2 font-mono text-xs"
      >
        {url}
      </pre>
      <div className="flex flex-wrap gap-2">
        <Button type="button" size="sm" variant="outline" onClick={() => copy(url)}>
          <Copy className="mr-1.5 h-4 w-4" aria-hidden="true" />
          Copier
        </Button>
        <Button type="button" size="sm" variant="ghost" onClick={onDismiss}>
          J’ai transmis le lien
        </Button>
      </div>
    </div>
  );
}

function InviteDialog({
  open,
  onOpenChange,
  onCreated,
}: {
  open: boolean;
  onOpenChange: (next: boolean) => void;
  onCreated: (token: string) => void;
}): JSX.Element {
  const create = useCreateUser();
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<DashboardRole>('viewer');

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        onOpenChange(next);
        if (!next) {
          setName('');
          setEmail('');
          setRole('viewer');
        }
      }}
    >
      <DialogContent data-testid="invite-dialog">
        <DialogHeader>
          <DialogTitle>Inviter un utilisateur</DialogTitle>
          <DialogDescription>
            Un jeton personnel est créé et affiché une seule fois. Transmettez-le par un canal sûr —
            il vaut identité sur ce dashboard.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <div className="grid gap-1.5">
            <Label htmlFor="invite-name">Nom</Label>
            <Input
              id="invite-name"
              data-testid="invite-name"
              value={name}
              autoComplete="off"
              onChange={(e) => {
                setName(e.target.value);
              }}
            />
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="invite-email">Courriel (facultatif)</Label>
            <Input
              id="invite-email"
              data-testid="invite-email"
              value={email}
              autoComplete="off"
              onChange={(e) => {
                setEmail(e.target.value);
              }}
            />
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="invite-role">Rôle</Label>
            <Select value={role} onValueChange={(value) => setRole(value as DashboardRole)}>
              <SelectTrigger id="invite-role" data-testid="invite-role" className="w-56">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {ROLES.map((value) => (
                  <SelectItem key={value} value={value}>
                    {ROLE_LABELS[value]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        </div>
        <DialogFooter>
          <Button
            type="button"
            data-testid="invite-submit"
            disabled={name.trim().length === 0 || create.isPending}
            onClick={() => {
              create.mutate(
                { name: name.trim(), email: email.trim() === '' ? undefined : email.trim(), role },
                {
                  onSuccess: (result) => {
                    if (result.token !== undefined) onCreated(result.token);
                    onOpenChange(false);
                    setName('');
                    setEmail('');
                    setRole('viewer');
                  },
                },
              );
            }}
          >
            Inviter
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** One confirmation, reused by rotate / disable / enable. */
function ConfirmAction({
  user,
  kind,
  onConfirm,
  onCancel,
}: {
  user: AdminDashboardUser;
  kind: 'rotate' | 'disable' | 'enable';
  onConfirm: () => void;
  onCancel: () => void;
}): JSX.Element {
  const copy_ = {
    rotate: {
      title: `Renouveler le jeton de « ${user.name} » ?`,
      body: 'Son jeton actuel cessera de fonctionner immédiatement, sur toutes ses machines. Le nouveau lien ne sera affiché qu’une seule fois.',
      action: 'Renouveler',
    },
    disable: {
      title: `Désactiver « ${user.name} » ?`,
      body: 'Son jeton est refusé dès la prochaine requête. Le compte n’est pas supprimé : ses actions passées restent lisibles dans le journal d’audit.',
      action: 'Désactiver',
    },
    enable: {
      title: `Réactiver « ${user.name} » ?`,
      body: 'Son jeton redevient valable, tel qu’il était. Renouvelez-le si vous ne savez pas qui l’a lu entre-temps.',
      action: 'Réactiver',
    },
  }[kind];

  return (
    <AlertDialog open onOpenChange={(next) => !next && onCancel()}>
      <AlertDialogContent data-testid="user-confirm">
        <AlertDialogHeader>
          <AlertDialogTitle>{copy_.title}</AlertDialogTitle>
          <AlertDialogDescription>{copy_.body}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Annuler</AlertDialogCancel>
          <AlertDialogAction data-testid="user-confirm-action" onClick={onConfirm}>
            {copy_.action}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

export function UsersCard(): JSX.Element | null {
  const me = useSession();
  const query = useUsers(me.permissions.manageUsers);
  const rotate = useRotateUserToken();
  const setDisabled = useSetUserDisabled();
  const setRole = useSetUserRole();

  const [inviteOpen, setInviteOpen] = useState(false);
  const [oneTime, setOneTime] = useState<{ title: string; token: string } | null>(null);
  const [confirm, setConfirm] = useState<{
    user: AdminDashboardUser;
    kind: 'rotate' | 'disable' | 'enable';
  } | null>(null);

  // Not merely disabled: the list itself is privileged. The server refuses it
  // too — this is only the courtesy of not showing an empty locked card.
  if (!me.permissions.manageUsers) return null;

  return (
    <Card>
      <CardHeader>
        <CardTitle>Utilisateurs</CardTitle>
        <CardDescription>
          Chaque humain a son propre jeton et son propre rôle, et chacune de ses actions porte son
          nom dans le journal d’audit. Le jeton historique{' '}
          <code className="font-mono">dashboard.token</code> reste valable et compte comme{' '}
          <code className="font-mono">root</code> (administrateur).
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {oneTime !== null ? (
          <OneTimeToken
            title={oneTime.title}
            token={oneTime.token}
            onDismiss={() => setOneTime(null)}
          />
        ) : null}

        <Button type="button" data-testid="invite-open" onClick={() => setInviteOpen(true)}>
          <UserPlus className="mr-1.5 h-4 w-4" aria-hidden="true" />
          Inviter
        </Button>

        <QueryState
          isLoading={query.isLoading}
          error={query.error}
          data={query.data}
          errorLabel="Impossible de lire la liste des utilisateurs"
          emptyMessage="Aucun utilisateur : seul le jeton historique (root) donne accès."
          isEmpty={(data) => data.users.length === 0}
          rows={3}
        >
          {(data) => (
            <div className="overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Nom</TableHead>
                    <TableHead className="w-44">Rôle</TableHead>
                    <TableHead>Courriel</TableHead>
                    <TableHead className="w-28">Créé</TableHead>
                    <TableHead className="w-32">Dernière activité</TableHead>
                    <TableHead className="w-24">État</TableHead>
                    <TableHead className="w-56">Actions</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {data.users.map((user) => {
                    const active = user.disabledAt === undefined;
                    return (
                      <TableRow key={user.id} data-testid="user-row">
                        <TableCell className="font-medium">{user.name}</TableCell>
                        <TableCell>
                          <Select
                            value={user.role}
                            onValueChange={(value) => {
                              setRole.mutate({ id: user.id, role: value as DashboardRole });
                            }}
                          >
                            <SelectTrigger
                              className="h-8 w-40"
                              aria-label={`Rôle de ${user.name}`}
                              data-testid="user-role"
                            >
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                              {ROLES.map((value) => (
                                <SelectItem key={value} value={value}>
                                  {ROLE_LABELS[value]}
                                </SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                        </TableCell>
                        <TableCell className="text-sm text-muted-foreground">
                          {user.email ?? '—'}
                        </TableCell>
                        <TableCell
                          className="whitespace-nowrap text-sm text-muted-foreground"
                          title={user.createdAt}
                        >
                          {relativeAgo(user.createdAt)}
                        </TableCell>
                        <TableCell
                          className="whitespace-nowrap text-sm text-muted-foreground"
                          title={user.lastSeenAt ?? 'jamais vu'}
                        >
                          {user.lastSeenAt === undefined ? 'jamais' : relativeAgo(user.lastSeenAt)}
                        </TableCell>
                        <TableCell>
                          {active ? (
                            <Badge variant="outline">actif</Badge>
                          ) : (
                            <Badge variant="destructive">désactivé</Badge>
                          )}
                        </TableCell>
                        <TableCell>
                          <div className="flex flex-wrap gap-1.5">
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              data-testid="user-rotate"
                              disabled={rotate.isPending}
                              onClick={() => setConfirm({ user, kind: 'rotate' })}
                            >
                              <KeyRound className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
                              Jeton
                            </Button>
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              data-testid="user-toggle"
                              disabled={setDisabled.isPending}
                              onClick={() =>
                                setConfirm({ user, kind: active ? 'disable' : 'enable' })
                              }
                            >
                              {active ? (
                                <ShieldOff className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
                              ) : (
                                <ShieldCheck className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
                              )}
                              {active ? 'Désactiver' : 'Réactiver'}
                            </Button>
                          </div>
                        </TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            </div>
          )}
        </QueryState>
      </CardContent>

      <InviteDialog
        open={inviteOpen}
        onOpenChange={setInviteOpen}
        onCreated={(token) => setOneTime({ title: 'Lien d’invitation', token })}
      />

      {confirm !== null ? (
        <ConfirmAction
          user={confirm.user}
          kind={confirm.kind}
          onCancel={() => setConfirm(null)}
          onConfirm={() => {
            const { user, kind } = confirm;
            setConfirm(null);
            if (kind === 'rotate') {
              rotate.mutate(user.id, {
                onSuccess: (result) => {
                  if (result.token !== undefined) {
                    setOneTime({ title: `Nouveau jeton de « ${user.name} »`, token: result.token });
                  }
                },
              });
              return;
            }
            setDisabled.mutate({ id: user.id, disabled: kind === 'disable' });
          }}
        />
      ) : null}
    </Card>
  );
}
