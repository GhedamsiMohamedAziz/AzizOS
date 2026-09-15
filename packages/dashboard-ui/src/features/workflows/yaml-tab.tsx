/**
 * Onglet « YAML » : l'éditeur de définition, validé en direct.
 *
 * VALIDATION IS THE SERVER'S, NOT A CLIENT-SIDE APPROXIMATION. The rules that
 * make a definition valid — the closed command allowlist, the DAG, the
 * `${{ }}` grammar, the approval-target shapes — live in `@aziz/workflows`
 * and are enforced when the engine loads the file. A second, browser-side
 * copy of them would drift, and a definition the editor called valid would
 * fail at 08:00 in the supervisor. So every keystroke (debounced) asks the
 * same `parseWorkflowDefinition` the engine uses, and shows exactly the
 * issues it raised, at the paths it named.
 *
 * DEBOUNCED, 500 ms. Each check is a real parse on the server; a request per
 * keystroke would be a request per keystroke. Half a second is long enough to
 * type a word and short enough that the error list feels attached to what is
 * being typed.
 *
 * THE SAVE DIALOG EXISTS ONLY FOR AN ENABLED WORKFLOW. Saving a disabled
 * definition changes nothing that runs; saving an ENABLED one changes what
 * the fleet will do at its next passage, without anybody asking again. That
 * is the sentence the dialog says, and the only case it appears in.
 */
import { useEffect, useRef, useState } from 'react';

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
import { Textarea } from '@/components/ui/textarea';
import { ServerChangedBanner } from '@/components/server-changed-banner';
import { useSaveWorkflow, useValidateWorkflow } from '@/api/mutations';
import { ADMIN_ONLY_REASON, usePermissions } from '@/features/shell/session';
import { useServerDraft } from '@/lib/use-server-draft';
import type { WorkflowIssue, WorkflowValidation } from '@/api/types';

/** How long the editor waits after the last keystroke before asking the server. */
const DEBOUNCE_MS = 500;

const sameYaml = (a: string, b: string): boolean => a === b;

/** The issues the server raised, each at the path it belongs to. */
function IssueList({ issues }: { issues: readonly WorkflowIssue[] }): JSX.Element {
  return (
    <ul className="space-y-1" role="alert" data-testid="workflow-yaml-issues">
      {issues.map((issue, index) => (
        <li key={index} className="text-sm">
          <code className="mr-1.5 rounded bg-destructive/15 px-1 font-mono text-xs text-destructive">
            {issue.path}
          </code>
          {issue.message}
        </li>
      ))}
    </ul>
  );
}

/**
 * Les avertissements : une definition VALIDE que l'operateur n'a
 * probablement pas voulue telle quelle (modele de menaces M6, et « workflow
 * sans effet »).
 *
 * Ils ne bloquent pas l'enregistrement — un avertissement qui bloque est une
 * erreur deguisee — et ils s'affichent A COTE du badge « valide », jamais a
 * la place : la definition est bien valide, et le dire autrement ferait
 * douter de la validation elle-meme.
 */
function WarningList({ warnings }: { warnings: readonly WorkflowIssue[] }): JSX.Element {
  return (
    <ul className="space-y-1" data-testid="workflow-yaml-warnings">
      {warnings.map((warning, index) => (
        <li key={index} className="text-sm">
          <code className="mr-1.5 rounded bg-warn/15 px-1 font-mono text-xs text-warn">
            {warning.path}
          </code>
          {warning.message}
        </li>
      ))}
    </ul>
  );
}

export function YamlTab({
  name,
  yaml,
  enabled,
}: {
  name: string;
  /** The file's exact bytes, as the server last served them. */
  yaml: string;
  /** Whether the STORED definition is enabled — decides the save dialog. */
  enabled: boolean;
}): JSX.Element {
  const canAdmin = usePermissions().editDenyRules;
  const save = useSaveWorkflow();
  const validate = useValidateWorkflow();

  const [result, setResult] = useState<WorkflowValidation | null>(null);
  const [confirming, setConfirming] = useState(false);

  /**
   * The editor's text belongs to the operator, exactly as in
   * `prompt-tab.tsx`; see `lib/use-server-draft.ts`. What the previous effect
   * here could not do is tell the two interesting refetches apart: it treated
   * "the server said the same thing again" and "someone restored a version
   * while you were typing" identically, keeping the draft in both cases and
   * so never mentioning the second. The draft is still never overwritten —
   * but a real divergence now surfaces as a banner instead of vanishing.
   */
  const draft = useServerDraft<string>(name, yaml, sameYaml);
  const text = draft.value ?? yaml;
  const dirty = draft.dirty;
  const setText = draft.setValue;

  const growRef = useRef<HTMLTextAreaElement | null>(null);
  useEffect(() => {
    const el = growRef.current;
    if (el === null) return;
    el.style.height = 'auto';
    el.style.height = `${String(el.scrollHeight)}px`;
  }, [text]);

  // The live check. `mutateAsync` is deliberately not used: an in-flight
  // check whose text is already stale must simply be replaced by the next
  // one, and React Query's `mutate` already keeps only the latest result.
  const runValidation = validate.mutate;
  useEffect(() => {
    const id = setTimeout(() => {
      runValidation(
        { yaml: text },
        {
          onSuccess: (value) => {
            setResult(value);
          },
          onError: () => {
            // A transport failure is NOT « your YAML is wrong »: leave the
            // last real verdict on screen rather than inventing a refusal.
            setResult(null);
          },
        },
      );
    }, DEBOUNCE_MS);
    return () => {
      clearTimeout(id);
    };
  }, [text, runValidation]);

  const commit = (): void => {
    save.mutate(
      { name, yaml: text },
      {
        onSuccess: (value) => {
          // The save IS the new server state, so the base moves with it and
          // the button goes back to disabled without waiting for a refetch.
          if (value.ok) draft.markSaved(text);
        },
      },
    );
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle>Définition YAML</CardTitle>
        <CardDescription>
          Chaque enregistrement crée une version restaurable. La validation est celle du moteur : ce
          que cet éditeur accepte, le superviseur l’exécutera.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        {draft.incoming !== undefined ? (
          <ServerChangedBanner
            what="Cette définition"
            testId="workflow-yaml-server-changed"
            onReload={draft.reload}
            onKeep={draft.keep}
          />
        ) : null}
        <label className="sr-only" htmlFor="workflow-yaml">
          Définition YAML de {name}
        </label>
        <Textarea
          id="workflow-yaml"
          ref={growRef}
          data-testid="workflow-yaml-editor"
          spellCheck={false}
          readOnly={!canAdmin}
          value={text}
          className="min-h-[40vh] resize-y overflow-hidden font-mono text-xs"
          onChange={(event) => {
            setText(event.target.value);
          }}
        />

        <div aria-live="polite" className="min-h-[1.5rem]">
          {result === null ? (
            <span className="text-xs text-muted-foreground">Validation en cours…</span>
          ) : result.ok ? (
            <div className="space-y-2">
              <Badge variant="ok" data-testid="workflow-yaml-valid">
                Définition valide · {String(result.parsed?.steps.length ?? 0)} étape(s)
              </Badge>
              {result.warnings === undefined || result.warnings.length === 0 ? null : (
                <div className="space-y-2 rounded-md border border-warn/40 bg-warn/10 p-3">
                  <p className="text-sm font-medium">
                    {result.warnings.length} avertissement(s) — l’enregistrement reste possible.
                  </p>
                  <WarningList warnings={result.warnings} />
                </div>
              )}
            </div>
          ) : (
            <div className="space-y-2 rounded-md border border-destructive/40 bg-destructive/10 p-3">
              <p className="text-sm font-medium">
                {result.issues.length} erreur(s) — rien n’a été enregistré.
              </p>
              <IssueList issues={result.issues} />
            </div>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            data-testid="workflow-yaml-save"
            disabled={!canAdmin || !dirty || save.isPending || result?.ok !== true}
            onClick={() => {
              if (enabled) setConfirming(true);
              else commit();
            }}
          >
            Enregistrer
          </Button>
          <Button
            type="button"
            variant="outline"
            data-testid="workflow-yaml-check"
            disabled={validate.isPending}
            onClick={() => {
              runValidation(
                { yaml: text },
                {
                  onSuccess: (value) => {
                    setResult(value);
                  },
                },
              );
            }}
          >
            Vérifier
          </Button>
          <Button type="button" variant="ghost" disabled={!dirty} onClick={draft.discard}>
            Réinitialiser
          </Button>
          {/* Says WHY a control is unavailable rather than leaving it greyed. */}
          {!canAdmin ? (
            <span className="text-xs text-muted-foreground">{ADMIN_ONLY_REASON}</span>
          ) : !dirty ? (
            <span className="text-xs text-muted-foreground">
              Aucune modification à enregistrer.
            </span>
          ) : result?.ok === false ? (
            <span className="text-xs text-muted-foreground">
              Corrigez les erreurs ci-dessus pour pouvoir enregistrer.
            </span>
          ) : null}
        </div>
      </CardContent>

      <AlertDialog open={confirming} onOpenChange={setConfirming}>
        <AlertDialogContent data-testid="workflow-yaml-save-dialog">
          <AlertDialogHeader>
            <AlertDialogTitle>Enregistrer « {name} » ?</AlertDialogTitle>
            <AlertDialogDescription>
              Ce workflow est activé : les prochains runs utiliseront cette version. Les runs déjà
              en cours gardent la version avec laquelle ils ont démarré. La version actuelle reste
              restaurable depuis l’onglet Versions.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Annuler</AlertDialogCancel>
            <AlertDialogAction
              data-testid="workflow-yaml-save-confirm"
              onClick={() => {
                setConfirming(false);
                commit();
              }}
            >
              Enregistrer
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Card>
  );
}
