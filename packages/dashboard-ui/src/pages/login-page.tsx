/**
 * The login screen (lot « Utilisateurs & rôles »).
 *
 * It replaces the old "Jeton manquant" dead end. With several humans on one
 * dashboard, arriving without a token is no longer an operator mistake to be
 * explained — it is the normal way a colleague opens the page on a second day,
 * once `?token=` has been scrubbed from the address bar. So the page asks for
 * the token instead of telling the reader to go and find a different URL.
 *
 * The token is not validated here: `App` proves it by calling `/api/me`, and a
 * refusal comes back as `errorMessage`. That keeps exactly one place in the
 * app that decides whether a credential is good — the server.
 */
import { useState } from 'react';
import { KeyRound } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';

export function LoginPage({
  onSubmit,
  errorMessage,
}: {
  onSubmit: (token: string) => void;
  /** The server's own French refusal, when a token was already tried and rejected. */
  errorMessage?: string | undefined;
}): JSX.Element {
  const [token, setToken] = useState('');

  return (
    <div className="flex min-h-screen items-center justify-center bg-background p-4">
      <Card className="w-full max-w-md">
        <CardHeader>
          <div className="flex items-center gap-2">
            <KeyRound className="h-5 w-5" aria-hidden="true" />
            <CardTitle>Connexion</CardTitle>
          </div>
          <CardDescription>
            Collez votre jeton d’accès personnel. Il vous a été remis une seule fois, à la création
            de votre compte.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <form
            className="space-y-3"
            onSubmit={(event) => {
              event.preventDefault();
              const trimmed = token.trim();
              if (trimmed.length > 0) onSubmit(trimmed);
            }}
          >
            <div className="grid gap-1.5">
              <Label htmlFor="login-token">Jeton d’accès</Label>
              <Input
                id="login-token"
                data-testid="login-token"
                // `type="password"`: the field is filled by pasting, and a
                // token read over somebody's shoulder is a whole identity.
                type="password"
                autoComplete="off"
                autoFocus
                spellCheck={false}
                className="font-mono"
                value={token}
                onChange={(event) => {
                  setToken(event.target.value);
                }}
              />
            </div>
            {errorMessage !== undefined ? (
              <p role="alert" data-testid="login-error" className="text-sm text-destructive">
                {errorMessage}
              </p>
            ) : null}
            <Button type="submit" data-testid="login-submit" disabled={token.trim().length === 0}>
              Se connecter
            </Button>
          </form>
          <p className="mt-4 text-sm text-muted-foreground">
            Vous n’avez pas de jeton ? Demandez à un administrateur de vous inviter (
            <code className="font-mono">aziz users add</code>, ou la carte « Utilisateurs » de la
            page Système). L’administrateur, lui, peut lire le jeton historique dans{' '}
            <code className="font-mono">$AZIZ_HOME/dashboard.token</code>.
          </p>
        </CardContent>
      </Card>
    </div>
  );
}
