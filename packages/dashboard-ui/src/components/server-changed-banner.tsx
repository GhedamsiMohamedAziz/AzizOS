/**
 * "This changed on the server while you were editing."
 *
 * The banner exists so that refusing to overwrite a draft does not silently
 * hide a real change. An editor that simply ignores the server (to protect the
 * draft) is just as wrong as one that overwrites it: the operator ends up
 * saving over a version restored a minute ago without ever being told. So the
 * draft stays untouched on screen AND the divergence is announced, with both
 * ways out spelled out.
 */
import { History } from 'lucide-react';

import { Button } from '@/components/ui/button';

export function ServerChangedBanner({
  what,
  onReload,
  onKeep,
  testId,
}: {
  /** What moved, in French, e.g. "Cette persona". */
  what: string;
  onReload: () => void;
  onKeep: () => void;
  testId?: string;
}): JSX.Element {
  return (
    <div
      role="status"
      {...(testId !== undefined ? { 'data-testid': testId } : {})}
      className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-md border border-amber-500/40 bg-amber-500/10 p-3 text-sm"
    >
      <History className="h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" aria-hidden="true" />
      <p className="min-w-0 flex-1">
        <span className="font-medium">{what} a été modifiée sur le serveur</span> pendant votre
        saisie. Votre brouillon est intact — rien n’a été écrasé.
      </p>
      <div className="flex shrink-0 gap-2">
        <Button type="button" size="sm" variant="outline" onClick={onReload}>
          Recharger
        </Button>
        <Button type="button" size="sm" variant="ghost" onClick={onKeep}>
          Garder mon brouillon
        </Button>
      </div>
    </div>
  );
}
