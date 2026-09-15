/**
 * Thème et jeton — the two settings-shaped cards. (The audit trail has its own
 * card now, `audit-card.tsx`, since it grew a real read route.)
 *
 * ROTATING THE TOKEN FROM HERE was refused for a long time, on the argument
 * that "a dashboard that could rotate its own credential would let anyone
 * holding the current token lock the operator out". That is true, and it is
 * also exactly what rotation is FOR: the reason to rotate is precisely that
 * someone else may be holding the token. The protection that matters is
 * therefore not refusing the action, it is making it impossible to trigger by
 * accident — hence two deliberate steps, an explicit acknowledgement that the
 * current URL dies, and typing `ROTATE` by hand.
 *
 * The server adopts the new token in place, so this card can hand the operator
 * a working link immediately instead of telling them to restart a service.
 */
import { useState } from 'react';
import { Copy, Monitor, Moon, RefreshCw, Sun } from 'lucide-react';
import { toast } from 'sonner';

import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group';
import { useRotateToken } from '@/api/mutations';
import { useTheme, type ThemePreference } from '@/features/shell/theme';
import { usePermissions } from '@/features/shell/session';

export function ThemeCard(): JSX.Element {
  const { preference, setPreference } = useTheme();

  return (
    <Card>
      <CardHeader>
        <CardTitle>Thème</CardTitle>
        <CardDescription>
          « Système » suit l’apparence du système d’exploitation, en direct.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <ToggleGroup
          type="single"
          value={preference}
          onValueChange={(value) => {
            if (value) setPreference(value as ThemePreference);
          }}
          aria-label="Thème du tableau de bord"
          className="justify-start"
        >
          <ToggleGroupItem value="light" aria-label="Thème clair">
            <Sun className="mr-1.5 h-4 w-4" aria-hidden="true" />
            Clair
          </ToggleGroupItem>
          <ToggleGroupItem value="dark" aria-label="Thème sombre">
            <Moon className="mr-1.5 h-4 w-4" aria-hidden="true" />
            Sombre
          </ToggleGroupItem>
          <ToggleGroupItem value="system" aria-label="Thème système">
            <Monitor className="mr-1.5 h-4 w-4" aria-hidden="true" />
            Système
          </ToggleGroupItem>
        </ToggleGroup>
      </CardContent>
    </Card>
  );
}

/** The literal an operator must retype. Deliberately not localised: it is a safety catch, not prose. */
const ROTATE_CONFIRMATION = 'ROTATE';

export function TokenCard(): JSX.Element | null {
  const canRotate = usePermissions().rotateRootToken;
  const rotate = useRotateToken();
  const [open, setOpen] = useState(false);
  const [understood, setUnderstood] = useState(false);
  const [typed, setTyped] = useState('');
  const [newToken, setNewToken] = useState<string | null>(null);

  // Not merely disabled: this card is ONLY about the shared root credential,
  // and rotating it locks every other holder out. Nobody but an admin has any
  // business here, and the server refuses the route for anybody else.
  if (!canRotate) return null;

  const newUrl =
    newToken === null
      ? null
      : `${window.location.origin}/?token=${encodeURIComponent(newToken)}${window.location.hash}`;

  const reset = (): void => {
    setUnderstood(false);
    setTyped('');
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle>Jeton</CardTitle>
        <CardDescription>
          Le jeton de session vit dans <code className="font-mono">$AZIZ_HOME/dashboard.token</code>{' '}
          (0600). Le renouveler invalide immédiatement l’URL courante, partout.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        {newUrl !== null ? (
          <div className="space-y-2 rounded-md border border-warn/40 bg-warn/10 p-3">
            <p className="text-sm font-medium">Nouveau jeton — affiché une seule fois.</p>
            <pre
              data-testid="rotate-token-url"
              className="overflow-x-auto rounded-md border bg-background p-2 font-mono text-xs"
            >
              {newUrl}
            </pre>
            <div className="flex flex-wrap gap-2">
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => {
                  // `navigator.clipboard` is unavailable in some contexts
                  // (an insecure origin, a locked-down browser); the link is
                  // on screen either way, so a failure is a toast, not a
                  // dead end.
                  navigator.clipboard.writeText(newUrl).then(
                    () => toast.success('lien copié'),
                    () => toast.error('copie impossible — sélectionnez le lien à la main'),
                  );
                }}
              >
                <Copy className="mr-1.5 h-4 w-4" aria-hidden="true" />
                Copier
              </Button>
              <Button
                type="button"
                size="sm"
                data-testid="rotate-token-reload"
                onClick={() => {
                  // `replace`, and NOT `href = …` followed by `reload()`:
                  // those are two navigations racing each other, and the
                  // reload can commit the OLD url (with the dead token)
                  // before the assignment lands. Changing the query string
                  // is a full document load on its own, which is exactly
                  // what is wanted here.
                  window.location.replace(newUrl);
                }}
              >
                Recharger avec le nouveau jeton
              </Button>
            </div>
          </div>
        ) : (
          <Button
            type="button"
            variant="outline"
            data-testid="rotate-token-open"
            onClick={() => {
              reset();
              setOpen(true);
            }}
          >
            <RefreshCw className="mr-1.5 h-4 w-4" aria-hidden="true" />
            Renouveler le jeton
          </Button>
        )}
        <p className="text-sm text-muted-foreground">
          Depuis un terminal, l’équivalent est{' '}
          <code className="font-mono">aziz dashboard rotate-token</code> — mais celui-là demande un
          redémarrage du service pour prendre effet.
        </p>
      </CardContent>

      <AlertDialog
        open={open}
        onOpenChange={(next) => {
          setOpen(next);
          if (!next) reset();
        }}
      >
        <AlertDialogContent data-testid="rotate-token-dialog">
          <AlertDialogHeader>
            <AlertDialogTitle>Renouveler le jeton du dashboard ?</AlertDialogTitle>
            <AlertDialogDescription>
              L’URL actuelle cessera de fonctionner immédiatement : cet onglet, les autres onglets,
              les favoris et toute autre machine ouverte sur ce dashboard. Le nouveau lien ne sera
              affiché qu’une seule fois.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <div className="space-y-3">
            <div className="flex items-start gap-2">
              <Switch
                id="rotate-understood"
                data-testid="rotate-token-understood"
                checked={understood}
                onCheckedChange={setUnderstood}
              />
              <Label htmlFor="rotate-understood" className="text-sm font-normal leading-snug">
                Je comprends que l’URL actuelle cessera de fonctionner.
              </Label>
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="rotate-typed" className="text-sm">
                Tapez <code className="font-mono">{ROTATE_CONFIRMATION}</code> pour confirmer
              </Label>
              <Input
                id="rotate-typed"
                data-testid="rotate-token-typed"
                value={typed}
                autoComplete="off"
                onChange={(e) => {
                  setTyped(e.target.value);
                }}
              />
            </div>
          </div>
          <AlertDialogFooter>
            <AlertDialogCancel>Annuler</AlertDialogCancel>
            {/* Not an `AlertDialogAction`: that primitive closes the dialog on
                click, which would dismiss it before the request settles and
                lose the one-time token on failure. */}
            <Button
              type="button"
              data-testid="rotate-token-confirm"
              disabled={!understood || typed !== ROTATE_CONFIRMATION || rotate.isPending}
              onClick={() => {
                rotate.mutate(undefined, {
                  onSuccess: (result) => {
                    if (result.token === undefined) return;
                    setNewToken(result.token);
                    setOpen(false);
                    reset();
                    toast.success('jeton renouvelé');
                  },
                });
              }}
            >
              Renouveler
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Card>
  );
}
