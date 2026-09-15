/** « Nouvel agent » — the roster's create form, in a Dialog. */
import { Plus } from 'lucide-react';
import { useState } from 'react';

import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { useCreateAgent } from '@/api/mutations';
import { useAgents } from '@/api/queries';
import type { AdminCreateAgentParams } from '@/api/types';
import { useCanMutate } from '@/features/shell/session';

/** `undefined` for an untouched field, so the server keeps its own default instead of storing "". */
function trimmed(value: string): string | undefined {
  const t = value.trim();
  return t.length > 0 ? t : undefined;
}

/**
 * Mirrors `AGENT_NAME_PATTERN` in `@aziz/core`'s `agent-name.ts`, the rule the
 * server really enforces. Duplicated rather than imported because this bundle
 * runs in a browser and does not depend on `@aziz/core` -- keep the two in
 * sync by hand, exactly as `dashboard-server.ts` does for the watch
 * thresholds it borrows from `@aziz/cli`.
 */
const AGENT_NAME_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;

/** Deliberately permissive: the server owns the real verdict, this only catches typos. */
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** The name of every field that can carry its own validation message. */
type FieldName = 'name' | 'firstName' | 'email' | 'shape';

/** One field's validation message; renders nothing when the field is valid. */
function FieldError({
  id,
  message,
}: {
  id: string;
  message: string | undefined;
}): JSX.Element | null {
  if (message === undefined) return null;
  return (
    <p id={id} role="alert" className="text-xs text-destructive">
      {message}
    </p>
  );
}

export function NewAgentDialog(): JSX.Element {
  const canMutate = useCanMutate();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  const [template, setTemplate] = useState('');
  const [firstName, setFirstName] = useState('');
  const [email, setEmail] = useState('');
  const [role, setRole] = useState('');
  const [touched, setTouched] = useState<Partial<Record<FieldName, boolean>>>({});
  const createAgent = useCreateAgent();
  const agents = useAgents();

  const reset = (): void => {
    setName('');
    setTemplate('');
    setFirstName('');
    setEmail('');
    setRole('');
    setTouched({});
  };

  const touch = (field: FieldName): void => {
    setTouched((prev) => ({ ...prev, [field]: true }));
  };

  // Exactly what `buildAdminActions().createAgent` refuses, field by field, so
  // the operator reads WHICH input is wrong instead of facing a `Créer` button
  // that is greyed out for no stated reason.
  const trimmedName = name.trim();
  const takenNames = new Set((agents.data ?? []).map((a) => a.name));
  const errors: Partial<Record<FieldName, string>> = {};
  if (trimmedName.length === 0) {
    errors.name = 'Le nom est obligatoire.';
  } else if (!AGENT_NAME_PATTERN.test(trimmedName)) {
    errors.name =
      'Nom invalide : minuscules, chiffres et tirets uniquement, en commençant par une lettre (32 caractères max).';
  } else if (takenNames.has(trimmedName)) {
    errors.name = 'Ce nom est déjà pris par un agent du roster.';
  }
  if (firstName.trim().length === 0) errors.firstName = 'Le prénom est obligatoire.';
  if (email.trim().length === 0) {
    errors.email = 'Le courriel est obligatoire.';
  } else if (!EMAIL_PATTERN.test(email.trim())) {
    errors.email = 'Courriel invalide.';
  }
  if (template.trim().length === 0 && role.trim().length === 0) {
    errors.shape = 'Choisissez un modèle ou un rôle.';
  }

  // A message is shown once its field has been touched, or once the operator
  // has tried to submit. `Créer` is disabled exactly while one is displayed --
  // never silently, and never while the form is merely pristine.
  //
  // `shape` is the exception: "un modèle OU un rôle" is a rule about the form
  // as a whole, not about one input, so waiting for the operator to touch a
  // field they are meant to leave empty would hide the only message that
  // explains why the form is incomplete. It appears as soon as the form is
  // engaged at all.
  const engaged = Object.keys(touched).length > 0;
  const shown = (field: FieldName): string | undefined => {
    if (field === 'shape') return engaged ? errors.shape : undefined;
    return touched[field] === true ? errors[field] : undefined;
  };
  const anyShown = (['name', 'firstName', 'email', 'shape'] as const).some(
    (f) => shown(f) !== undefined,
  );

  const submit = (event: React.FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    if (Object.keys(errors).length > 0) {
      setTouched({ name: true, firstName: true, email: true, shape: true });
      return;
    }
    const params: AdminCreateAgentParams = {
      name: name.trim(),
      ...(trimmed(template) !== undefined ? { template: trimmed(template) as string } : {}),
      ...(trimmed(firstName) !== undefined ? { firstName: trimmed(firstName) as string } : {}),
      ...(trimmed(email) !== undefined ? { email: trimmed(email) as string } : {}),
      ...(trimmed(role) !== undefined ? { role: trimmed(role) as string } : {}),
    };
    createAgent.mutate(params, {
      onSuccess: () => {
        setOpen(false);
        reset();
      },
    });
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) reset();
      }}
    >
      {/* The trigger is the only way in; hiding it hides the whole flow. */}
      <DialogTrigger asChild>
        <Button type="button" variant="outline" size="sm" hidden={!canMutate}>
          <Plus className="mr-1 h-4 w-4" aria-hidden="true" />
          Nouvel agent
        </Button>
      </DialogTrigger>
      <DialogContent>
        <form onSubmit={submit}>
          <DialogHeader>
            <DialogTitle>Nouvel agent</DialogTitle>
            <DialogDescription>
              Crée un dossier d’agent sous <code className="font-mono">$AZIZ_HOME/agents</code>. Le
              nom, le prénom et le courriel sont obligatoires, et il faut EN PLUS un modèle ou un
              rôle : c’est lui qui fournit la persona et la politique de départ, sans quoi il n’y
              aurait rien à écrire dans <code className="font-mono">agent.yaml</code>.
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-4 py-4">
            <div className="grid gap-2">
              <Label htmlFor="new-agent-name">Nom</Label>
              <Input
                id="new-agent-name"
                value={name}
                required
                autoComplete="off"
                placeholder="leo"
                aria-invalid={shown('name') !== undefined}
                aria-describedby={shown('name') !== undefined ? 'new-agent-name-error' : undefined}
                onChange={(e) => {
                  setName(e.target.value);
                  touch('name');
                }}
                onBlur={() => {
                  touch('name');
                }}
              />
              <FieldError id="new-agent-name-error" message={shown('name')} />
            </div>
            <div className="grid gap-2">
              <Label htmlFor="new-agent-template">Modèle (ou rôle ci-dessous)</Label>
              <Input
                id="new-agent-template"
                value={template}
                autoComplete="off"
                placeholder="par défaut"
                onChange={(e) => {
                  setTemplate(e.target.value);
                  touch('shape');
                }}
              />
            </div>
            <div className="grid gap-2 sm:grid-cols-2">
              <div className="grid gap-2">
                <Label htmlFor="new-agent-firstname">Prénom</Label>
                <Input
                  id="new-agent-firstname"
                  value={firstName}
                  required
                  autoComplete="off"
                  aria-invalid={shown('firstName') !== undefined}
                  onChange={(e) => {
                    setFirstName(e.target.value);
                    touch('firstName');
                  }}
                  onBlur={() => {
                    touch('firstName');
                  }}
                />
                <FieldError id="new-agent-firstname-error" message={shown('firstName')} />
              </div>
              <div className="grid gap-2">
                <Label htmlFor="new-agent-email">Courriel</Label>
                <Input
                  id="new-agent-email"
                  type="email"
                  value={email}
                  required
                  autoComplete="off"
                  aria-invalid={shown('email') !== undefined}
                  onChange={(e) => {
                    setEmail(e.target.value);
                    touch('email');
                  }}
                  onBlur={() => {
                    touch('email');
                  }}
                />
                <FieldError id="new-agent-email-error" message={shown('email')} />
              </div>
            </div>
            <div className="grid gap-2">
              <Label htmlFor="new-agent-role">Rôle</Label>
              <Input
                id="new-agent-role"
                value={role}
                autoComplete="off"
                onChange={(e) => {
                  setRole(e.target.value);
                  touch('shape');
                }}
              />
              <FieldError id="new-agent-shape-error" message={shown('shape')} />
            </div>
          </div>
          <DialogFooter>
            <Button
              type="button"
              variant="ghost"
              onClick={() => {
                setOpen(false);
              }}
            >
              Annuler
            </Button>
            <Button type="submit" disabled={anyShown || createAgent.isPending}>
              {createAgent.isPending ? 'Création…' : 'Créer'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
