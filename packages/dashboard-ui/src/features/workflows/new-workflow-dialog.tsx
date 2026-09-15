/**
 * « Nouveau » : partir d'un exemple du dépôt, ou d'une définition minimale.
 *
 * TWO DOORS, ONE DIALOG. Importing an example and starting from scratch are
 * the same act — "there is now a workflow called X that did not exist" — and
 * splitting them across two buttons would make the second one look like an
 * advanced mode. The examples come first because they are the answer for
 * almost everybody: the six of them are the plan's six use cases, already
 * valid, already commented.
 *
 * THE BLANK TEMPLATE IS DELIBERATELY RUNNABLE. A skeleton with a `TODO` in it
 * would fail validation on save and leave the operator with an error before
 * they typed anything. What is created instead is the smallest definition
 * that really validates — manual trigger, one whitelisted command — which the
 * editor then opens for real work.
 */
import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { FilePlus2, Plus } from 'lucide-react';

import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { ScrollArea } from '@/components/ui/scroll-area';
import { EmptyState, ErrorState, LoadingRows } from '@/components/states';
import { useImportWorkflowExample, useSaveWorkflow } from '@/api/mutations';
import { useWorkflowExamples } from '@/api/queries';
import { usePermissions } from '@/features/shell/session';
import { isMissingRoute } from './common';
import { rawTriggerText } from './labels';

/** A workflow name the registry accepts: the file name IS the workflow name. */
const NAME_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;

/** The smallest definition that really validates. See the module doc. */
function blankDefinition(name: string): string {
  return [
    `name: ${name}`,
    'description: À décrire',
    'version: 1',
    'enabled: false',
    'timezone: Africa/Tunis',
    'triggers:',
    '  - manual: true',
    'limits:',
    '  budget_usd: 1.0',
    'steps:',
    '  - id: etat',
    '    type: command',
    '    agent: leo',
    '    run: aziz status',
    '',
  ].join('\n');
}

export function NewWorkflowDialog(): JSX.Element | null {
  const canAdmin = usePermissions().editDenyRules;
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  const examples = useWorkflowExamples(open);
  const importExample = useImportWorkflowExample();
  const save = useSaveWorkflow();
  const navigate = useNavigate();

  // Creating a definition is a standing decision about the fleet: `admin`,
  // exactly like enabling one. An operator sees no button at all.
  if (!canAdmin) return null;

  const nameValid = NAME_PATTERN.test(name);

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button type="button" size="sm" data-testid="workflow-new">
          <Plus className="mr-1.5 h-4 w-4" aria-hidden="true" />
          Nouveau
        </Button>
      </DialogTrigger>
      <DialogContent className="max-w-2xl" data-testid="workflow-new-dialog">
        <DialogHeader>
          <DialogTitle>Nouveau workflow</DialogTitle>
          <DialogDescription>
            Partez d’un exemple du dépôt, ou créez une définition vide à compléter dans l’éditeur.
            Rien ne s’exécute avant que vous ne l’activiez.
          </DialogDescription>
        </DialogHeader>

        <section className="space-y-2">
          <h3 className="text-sm font-medium">Depuis un exemple</h3>
          {examples.isLoading ? (
            <LoadingRows rows={3} />
          ) : examples.error !== null ? (
            isMissingRoute(examples.error) ? (
              <p className="text-sm text-muted-foreground">
                Ce serveur ne propose pas d’exemples. Créez une définition vide ci-dessous.
              </p>
            ) : (
              <ErrorState error={examples.error} label="Impossible de lire les exemples" />
            )
          ) : (examples.data ?? []).length === 0 ? (
            <EmptyState message="Aucun exemple disponible." />
          ) : (
            <ScrollArea className="max-h-64 rounded-md border">
              <ul className="divide-y" data-testid="workflow-example-list">
                {(examples.data ?? []).map((example) => (
                  <li
                    key={example.file}
                    className="flex flex-wrap items-start justify-between gap-2 p-3"
                  >
                    <div className="min-w-0">
                      <p className="text-sm font-medium">{example.name}</p>
                      <p className="text-xs text-muted-foreground">{example.description}</p>
                      <p className="mt-1 text-xs text-muted-foreground">
                        {example.triggers.map(rawTriggerText).join(' · ')} ·{' '}
                        {String(example.stepCount)} étape(s)
                      </p>
                    </div>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      data-testid="workflow-example-import"
                      data-example={example.file}
                      disabled={example.installed || importExample.isPending}
                      onClick={() => {
                        importExample.mutate(
                          { file: example.file },
                          {
                            onSuccess: (result) => {
                              setOpen(false);
                              if (result.name !== undefined) {
                                void navigate(`/workflows/${encodeURIComponent(result.name)}`);
                              }
                            },
                          },
                        );
                      }}
                    >
                      {example.installed ? 'déjà installé' : 'Importer'}
                    </Button>
                  </li>
                ))}
              </ul>
            </ScrollArea>
          )}
        </section>

        <section className="space-y-2 border-t pt-4">
          <h3 className="text-sm font-medium">Ou partir d’une définition vide</h3>
          <div className="flex flex-wrap items-end gap-2">
            <div className="grid gap-1.5">
              <Label htmlFor="new-workflow-name">Nom</Label>
              <Input
                id="new-workflow-name"
                data-testid="workflow-new-name"
                className="w-64 font-mono"
                placeholder="rapport-hebdo"
                value={name}
                onChange={(event) => {
                  setName(event.target.value);
                }}
              />
            </div>
            <Button
              type="button"
              variant="outline"
              data-testid="workflow-new-blank"
              disabled={!nameValid || save.isPending}
              onClick={() => {
                save.mutate(
                  { name, yaml: blankDefinition(name) },
                  {
                    onSuccess: (result) => {
                      if (!result.ok) return;
                      setOpen(false);
                      setName('');
                      void navigate(`/workflows/${encodeURIComponent(name)}`);
                    },
                  },
                );
              }}
            >
              <FilePlus2 className="mr-1.5 h-4 w-4" aria-hidden="true" />
              Créer
            </Button>
          </div>
          {/* Says WHY the button is disabled rather than leaving it greyed. */}
          {name.length > 0 && !nameValid ? (
            <p className="text-xs text-destructive">
              Minuscules, chiffres et tirets, 32 caractères au plus, commençant par une lettre.
            </p>
          ) : null}
        </section>
      </DialogContent>
    </Dialog>
  );
}
