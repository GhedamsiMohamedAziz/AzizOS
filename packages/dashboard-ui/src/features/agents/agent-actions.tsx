/**
 * En-tête de détail d'un agent : état + cycle de vie (déployer/arrêter/
 * redémarrer) à gauche, menu d'actions secondaires (dupliquer, identité,
 * avatar, archiver) à droite.
 */
import { useState } from 'react';
import { Loader2, MoreHorizontal, Play, RotateCw, Square } from 'lucide-react';

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from '@/components/ui/alert-dialog';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import {
  useArchiveAgent,
  useDeployAgent,
  useDuplicateAgent,
  useRegenerateAvatar,
  useRestartAgent,
  useStopAgent,
  useUpdateIdentity,
} from '@/api/mutations';
import { AgentAvatar } from '@/components/agent-avatar';
import { relativeAgo } from '@/lib/format';
import type { AdminIdentityPatch, AgentSummary } from '@/api/types';
import { ADMIN_ONLY_REASON, useCanMutate, usePermissions } from '@/features/shell/session';

function DuplicateDialog({
  agent,
  open,
  onOpenChange,
}: {
  agent: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}): JSX.Element {
  const [name, setName] = useState('');
  const [firstName, setFirstName] = useState('');
  const [email, setEmail] = useState('');
  const mutation = useDuplicateAgent();

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Dupliquer {agent}</DialogTitle>
          <DialogDescription>Crée un nouvel agent à partir de celui-ci.</DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <div className="space-y-1.5">
            <Label htmlFor="dup-name">Nom</Label>
            <Input
              id="dup-name"
              value={name}
              onChange={(e) => {
                setName(e.target.value);
              }}
              placeholder="nouvel-agent"
              required
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="dup-first-name">Prénom</Label>
            <Input
              id="dup-first-name"
              value={firstName}
              onChange={(e) => {
                setFirstName(e.target.value);
              }}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="dup-email">E-mail</Label>
            <Input
              id="dup-email"
              type="email"
              value={email}
              onChange={(e) => {
                setEmail(e.target.value);
              }}
            />
          </div>
        </div>
        <DialogFooter>
          <Button
            type="button"
            variant="ghost"
            onClick={() => {
              onOpenChange(false);
            }}
          >
            Annuler
          </Button>
          <Button
            type="button"
            disabled={name.trim().length === 0 || mutation.isPending}
            onClick={() => {
              mutation.mutate(
                {
                  source: agent,
                  name: name.trim(),
                  ...(firstName.trim().length > 0 ? { firstName: firstName.trim() } : {}),
                  ...(email.trim().length > 0 ? { email: email.trim() } : {}),
                },
                {
                  onSuccess: () => {
                    onOpenChange(false);
                  },
                },
              );
            }}
          >
            {mutation.isPending ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : null}
            Dupliquer
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function IdentityDialog({
  agent,
  open,
  onOpenChange,
}: {
  agent: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}): JSX.Element {
  const [firstName, setFirstName] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [title, setTitle] = useState('');
  const [bio, setBio] = useState('');
  const [email, setEmail] = useState('');
  const [timezone, setTimezone] = useState('');
  const [language, setLanguage] = useState('');
  const [gitName, setGitName] = useState('');
  const mutation = useUpdateIdentity();

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Modifier l'identité de {agent}</DialogTitle>
          <DialogDescription>Seuls les champs remplis sont mis à jour.</DialogDescription>
        </DialogHeader>
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-1.5">
            <Label htmlFor="id-first-name">Prénom</Label>
            <Input
              id="id-first-name"
              value={firstName}
              onChange={(e) => {
                setFirstName(e.target.value);
              }}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="id-display-name">Nom affiché</Label>
            <Input
              id="id-display-name"
              value={displayName}
              onChange={(e) => {
                setDisplayName(e.target.value);
              }}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="id-title">Titre</Label>
            <Input
              id="id-title"
              value={title}
              onChange={(e) => {
                setTitle(e.target.value);
              }}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="id-email">E-mail</Label>
            <Input
              id="id-email"
              type="email"
              value={email}
              onChange={(e) => {
                setEmail(e.target.value);
              }}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="id-timezone">Fuseau horaire</Label>
            <Input
              id="id-timezone"
              value={timezone}
              onChange={(e) => {
                setTimezone(e.target.value);
              }}
              placeholder="Europe/Paris"
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="id-language">Langue</Label>
            <Input
              id="id-language"
              value={language}
              onChange={(e) => {
                setLanguage(e.target.value);
              }}
              placeholder="fr"
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="id-git-name">Nom git</Label>
            <Input
              id="id-git-name"
              value={gitName}
              onChange={(e) => {
                setGitName(e.target.value);
              }}
            />
          </div>
          <div className="space-y-1.5 sm:col-span-2">
            <Label htmlFor="id-bio">Bio</Label>
            <Textarea
              id="id-bio"
              value={bio}
              onChange={(e) => {
                setBio(e.target.value);
              }}
            />
          </div>
        </div>
        <DialogFooter>
          <Button
            type="button"
            disabled={mutation.isPending}
            onClick={() => {
              const patch: AdminIdentityPatch = {
                ...(firstName.trim().length > 0 ? { first_name: firstName.trim() } : {}),
                ...(displayName.trim().length > 0 ? { display_name: displayName.trim() } : {}),
                ...(title.trim().length > 0 ? { title: title.trim() } : {}),
                ...(bio.trim().length > 0 ? { bio: bio.trim() } : {}),
                ...(email.trim().length > 0 ? { email: email.trim() } : {}),
                ...(timezone.trim().length > 0 ? { timezone: timezone.trim() } : {}),
                ...(language.trim().length > 0 ? { language: language.trim() } : {}),
                ...(gitName.trim().length > 0 ? { git_name: gitName.trim() } : {}),
              };
              mutation.mutate(
                { agent, patch },
                {
                  onSuccess: () => {
                    onOpenChange(false);
                  },
                },
              );
            }}
          >
            {mutation.isPending ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : null}
            Enregistrer
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function ArchiveDialog({
  agent,
  open,
  onOpenChange,
}: {
  agent: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}): JSX.Element {
  const [confirmName, setConfirmName] = useState('');
  const [reason, setReason] = useState('');
  const mutation = useArchiveAgent();

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Archiver {agent}</DialogTitle>
          <DialogDescription>
            Cette action retire l'agent du roster. Retapez son nom pour confirmer.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <div className="space-y-1.5">
            <Label htmlFor="archive-confirm">Nom de l'agent</Label>
            <Input
              id="archive-confirm"
              value={confirmName}
              onChange={(e) => {
                setConfirmName(e.target.value);
              }}
              placeholder={agent}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="archive-reason">Raison (optionnel)</Label>
            <Textarea
              id="archive-reason"
              value={reason}
              onChange={(e) => {
                setReason(e.target.value);
              }}
            />
          </div>
        </div>
        <DialogFooter>
          <Button
            type="button"
            variant="destructive"
            disabled={confirmName !== agent || mutation.isPending}
            onClick={() => {
              mutation.mutate(
                {
                  agent,
                  confirmName,
                  ...(reason.trim().length > 0 ? { reason: reason.trim() } : {}),
                },
                {
                  onSuccess: () => {
                    onOpenChange(false);
                  },
                },
              );
            }}
          >
            {mutation.isPending ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : null}
            Archiver
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/**
 * A lifecycle button that always asks first.
 *
 * Deploy / stop / restart act on a REAL host process -- stopping one kills a
 * running agent mid-task -- so each one now names the agent and the action in
 * an `AlertDialog` before the mutation fires. `disabledReason`, when set,
 * blocks the action outright and explains why on hover; the trigger is
 * wrapped in a `span` because a disabled `button` receives no pointer events
 * and would otherwise swallow its own tooltip.
 */
export function ConfirmedAction({
  label,
  icon,
  variant,
  pending,
  disabledReason,
  title,
  description,
  confirmLabel,
  onConfirm,
}: {
  label: string;
  icon: JSX.Element;
  variant: 'default' | 'outline';
  pending: boolean;
  disabledReason?: string;
  title: string;
  description: string;
  confirmLabel: string;
  onConfirm: () => void;
}): JSX.Element {
  const disabled = pending || disabledReason !== undefined;
  const trigger = (
    <Button type="button" variant={variant} disabled={disabled}>
      {pending ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : icon}
      {label}
    </Button>
  );

  if (disabledReason !== undefined) {
    return (
      <Tooltip>
        <TooltipTrigger asChild>
          {/*
            `Button` carries `disabled:pointer-events-none`, so the cursor and
            the hover that opens this tooltip must both live on the wrapper.
          */}
          <span tabIndex={0} className="cursor-not-allowed">
            {trigger}
          </span>
        </TooltipTrigger>
        <TooltipContent>{disabledReason}</TooltipContent>
      </Tooltip>
    );
  }

  return (
    <AlertDialog>
      <AlertDialogTrigger asChild>{trigger}</AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          <AlertDialogDescription>{description}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Annuler</AlertDialogCancel>
          <AlertDialogAction onClick={onConfirm}>{confirmLabel}</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

export function AgentActions({ agent }: { agent: AgentSummary }): JSX.Element {
  const [dupOpen, setDupOpen] = useState(false);
  const [identityOpen, setIdentityOpen] = useState(false);
  const [archiveOpen, setArchiveOpen] = useState(false);
  const [avatarOpen, setAvatarOpen] = useState(false);

  const deploy = useDeployAgent();
  const stop = useStopAgent();
  const restart = useRestartAgent();
  const regenerateAvatar = useRegenerateAvatar();
  const canMutate = useCanMutate();
  const canArchive = usePermissions().archiveAgents;

  return (
    <div className="flex flex-wrap items-center justify-between gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <AgentAvatar name={agent.name} size="lg" />
        <h2 className="text-lg font-semibold">{agent.name}</h2>
        {agent.host.alive ? (
          <Badge variant="ok">
            vivant{agent.host.pid !== null ? ` · pid ${String(agent.host.pid)}` : ''}
          </Badge>
        ) : (
          <Badge variant="outline">arrêté</Badge>
        )}
        {agent.config === 'valide' ? (
          <Badge variant="ok">config valide</Badge>
        ) : agent.config === 'invalide' ? (
          <Badge variant="destructive">config invalide</Badge>
        ) : (
          <Badge variant="outline">config absente</Badge>
        )}
        {agent.suspended !== null ? (
          <Badge
            variant="warn"
            title={`depuis ${relativeAgo(agent.suspended.since)}, reprise ${relativeAgo(agent.suspended.resumeAt)}`}
          >
            suspendu
          </Badge>
        ) : null}
      </div>

      {/*
        The three lifecycle buttons plus the overflow menu measure ~420px,
        which pushed a 390px viewport 46px wide. They wrap instead.

        Hidden outright for a `viewer`: every control in this cluster mutates,
        so a disabled row of four buttons would be pure noise on a screen whose
        whole purpose is reading.
      */}
      <div className="flex flex-wrap items-center gap-2" hidden={!canMutate}>
        <ConfirmedAction
          label="Déployer"
          icon={<Play className="mr-2 h-4 w-4" />}
          variant="default"
          pending={deploy.isPending}
          // `deployLocal` refuses outright while a host is alive (two hosts on
          // one agent would corrupt its journal), so the button must not offer
          // an action the server will reject.
          {...(agent.host.alive ? { disabledReason: 'hôte déjà vivant' } : {})}
          title={`Déployer ${agent.name} ?`}
          description={`Un hôte va être démarré pour « ${agent.name} », qui reprendra son travail et pourra engager des dépenses.`}
          confirmLabel="Déployer"
          onConfirm={() => {
            deploy.mutate(agent.name);
          }}
        />
        <ConfirmedAction
          label="Arrêter"
          icon={<Square className="mr-2 h-4 w-4" />}
          variant="outline"
          pending={stop.isPending}
          {...(agent.host.alive ? {} : { disabledReason: 'hôte arrêté' })}
          title={`Arrêter ${agent.name} ?`}
          description={`L'hôte de « ${agent.name} » va être arrêté. Toute tâche en cours est interrompue.`}
          confirmLabel="Arrêter"
          onConfirm={() => {
            stop.mutate(agent.name);
          }}
        />
        <ConfirmedAction
          label="Redémarrer"
          icon={<RotateCw className="mr-2 h-4 w-4" />}
          variant="outline"
          pending={restart.isPending}
          {...(agent.host.alive ? {} : { disabledReason: 'hôte arrêté' })}
          title={`Redémarrer ${agent.name} ?`}
          description={`L'hôte de « ${agent.name} » va être arrêté puis relancé. Toute tâche en cours est interrompue.`}
          confirmLabel="Redémarrer"
          onConfirm={() => {
            restart.mutate(agent.name);
          }}
        />

        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button type="button" variant="ghost" size="icon" aria-label="Plus d'actions">
              <MoreHorizontal className="h-4 w-4" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem
              onSelect={() => {
                setDupOpen(true);
              }}
            >
              Dupliquer…
            </DropdownMenuItem>
            <DropdownMenuItem
              onSelect={() => {
                setIdentityOpen(true);
              }}
            >
              Modifier l'identité…
            </DropdownMenuItem>
            <DropdownMenuItem
              onSelect={() => {
                setAvatarOpen(true);
              }}
            >
              Régénérer l'avatar…
            </DropdownMenuItem>
            {/* Archiving moves a whole agent directory: admin-only, and the
                server refuses it for anybody else regardless. */}
            <DropdownMenuItem
              disabled={!canArchive}
              title={canArchive ? undefined : ADMIN_ONLY_REASON}
              onSelect={() => {
                setArchiveOpen(true);
              }}
            >
              Archiver…
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>

      <AlertDialog open={avatarOpen} onOpenChange={setAvatarOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Régénérer l&apos;avatar de {agent.name} ?</AlertDialogTitle>
            <AlertDialogDescription>
              L&apos;avatar actuel de « {agent.name} » sera remplacé. Cette action est définitive.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Annuler</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                regenerateAvatar.mutate(agent.name);
              }}
            >
              Régénérer
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <DuplicateDialog agent={agent.name} open={dupOpen} onOpenChange={setDupOpen} />
      <IdentityDialog agent={agent.name} open={identityOpen} onOpenChange={setIdentityOpen} />
      <ArchiveDialog agent={agent.name} open={archiveOpen} onOpenChange={setArchiveOpen} />
    </div>
  );
}
