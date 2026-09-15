/**
 * « Décrire un workflow » : une phrase, relue, puis enregistrée.
 *
 * WHY IT LIVES ON THE OVERVIEW. The Workflows page answers « qu'est-ce que la
 * flotte fait toute seule ? » to somebody who already knows what a workflow
 * is. This card answers the question BEFORE that one — « je voudrais que… » —
 * and the overview is where somebody arrives with that sentence in their head.
 *
 * NOTHING IS EVER SAVED AUTOMATICALLY. The agent writes a document; the
 * document is shown with its explanation, its open questions and its graph;
 * and it becomes a real workflow only on an explicit admin click, behind the
 * same confirmation the YAML editor uses. A generation that installed itself
 * would be a fleet deciding what it does on its own on the strength of one
 * sentence typed into a box.
 *
 * THE YAML STAYS EDITABLE, AND VALIDATED BY THE ENGINE. The textarea below is
 * the same contract as the Workflows page's editor: every keystroke
 * (debounced) is checked by `POST /api/admin/workflows/validate`, which is
 * `parseWorkflowDefinition` itself. So an operator who disagrees with one line
 * of the draft fixes it here rather than starting the conversation over.
 *
 * ROLES. `viewer` sees nothing at all (they can perform no mutation, and a
 * greyed-out generator is a permanently wasted row). `operator` may generate.
 * Only `admin` may enregistrer — writing a definition IS deciding what the
 * fleet does on its own, exactly like enabling one.
 */
import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { Sparkles } from 'lucide-react';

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
import { SelectFilter } from '@/components/list-controls';
import { ApiError } from '@/api/client';
import { useDraftWorkflow, useSaveWorkflow, useValidateWorkflow } from '@/api/mutations';
import { useAgents, useWorkflows } from '@/api/queries';
import { ADMIN_ONLY_REASON, usePermissions } from '@/features/shell/session';
import { usdText } from '@/lib/format';
import { WorkflowDag, type DagNode } from './dag';
import type { WorkflowDraftResult, WorkflowValidation } from '@/api/types';

/** Same debounce as the Workflows editor: a word's worth of typing. */
const DEBOUNCE_MS = 500;

/** Longest description the server accepts — mirrored here to say so early. */
const REQUEST_MAX_CHARS = 4000;

/** Longest workflow name the registry accepts. */
const NAME_MAX_CHARS = 32;

const PLACEHOLDER =
  'Chaque vendredi à 17 h, leo calcule le coût vérifié de la semaine, abedaziz rédige un résumé, ' +
  'je valide, puis ça part par mail à aziz@heal.dev.';

/** `mm:ss` — how long the agent has been writing. */
function elapsedText(seconds: number): string {
  const mm = Math.floor(seconds / 60);
  const ss = seconds % 60;
  return `${String(mm)}:${ss < 10 ? '0' : ''}${String(ss)}`;
}

/**
 * Rewrite the document's own `name:`.
 *
 * Anchored at column 0 with `m`, and applied once: a step's `title` or a
 * `properties.name` is indented, so the only line this can touch is the
 * definition's own name — which is exactly the field `saveWorkflow` checks
 * against the name it was posted under.
 */
export function withWorkflowName(yamlText: string, name: string): string {
  return /^name:/m.test(yamlText)
    ? yamlText.replace(/^name:[ \t]*.*$/m, `name: ${name}`)
    : `name: ${name}\n${yamlText}`;
}

/** `rapport-hebdo` → `rapport-hebdo-2` when the first is already installed. */
export function freeWorkflowName(base: string, taken: ReadonlySet<string>): string {
  if (!taken.has(base)) return base;
  for (let index = 2; index < 100; index += 1) {
    const suffix = `-${String(index)}`;
    const candidate = `${base.slice(0, NAME_MAX_CHARS - suffix.length)}${suffix}`;
    if (!taken.has(candidate)) return candidate;
  }
  return base;
}

/** The issues the server raised, each at the path it belongs to. */
function IssueList({ issues }: { issues: WorkflowValidation['issues'] }): JSX.Element {
  return (
    <ul className="space-y-1" role="alert" data-testid="workflow-draft-issues">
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

/** One sentence for a failure, in the operator's terms rather than the HTTP's. */
function failureText(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 404) {
      return 'Fonction indisponible sur ce serveur : redémarrez « aziz dashboard » après une mise à jour.';
    }
    return error.message;
  }
  return error instanceof Error ? error.message : String(error);
}

export function DescribeWorkflowCard(): JSX.Element | null {
  const permissions = usePermissions();
  const canAdmin = permissions.editDenyRules;

  const draft = useDraftWorkflow();
  const save = useSaveWorkflow();
  const validate = useValidateWorkflow();
  const agents = useAgents();
  const workflows = useWorkflows();

  const [request, setRequest] = useState('');
  const [agent, setAgent] = useState('');
  const [complement, setComplement] = useState('');
  const [result, setResult] = useState<WorkflowDraftResult | null>(null);
  const [yaml, setYaml] = useState('');
  const [validation, setValidation] = useState<WorkflowValidation | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [savedName, setSavedName] = useState<string | null>(null);
  const [elapsed, setElapsed] = useState(0);

  // The elapsed counter. It exists because the wait is genuinely long (an
  // agent takes a real turn): a spinner with no number reads as "frozen" after
  // twenty seconds, and this generation can legitimately take two minutes.
  const pending = draft.isPending;
  useEffect(() => {
    if (!pending) return;
    setElapsed(0);
    const started = Date.now();
    const id = setInterval(() => {
      setElapsed(Math.floor((Date.now() - started) / 1000));
    }, 1000);
    return () => {
      clearInterval(id);
    };
  }, [pending]);

  // The live check on the EDITED document, exactly as the Workflows editor
  // does it: the verdict on screen must always be the engine's, never the one
  // the generation returned for text that has since been changed.
  const runValidation = validate.mutate;
  useEffect(() => {
    if (yaml === '') return;
    const id = setTimeout(() => {
      runValidation(
        { yaml },
        {
          onSuccess: (value) => {
            setValidation(value);
          },
          onError: () => {
            // A transport failure is not « your YAML is wrong »: keep the last
            // real verdict rather than inventing a refusal.
          },
        },
      );
    }, DEBOUNCE_MS);
    return () => {
      clearTimeout(id);
    };
  }, [yaml, runValidation]);

  const growRef = useRef<HTMLTextAreaElement | null>(null);
  useEffect(() => {
    const el = growRef.current;
    if (el === null) return;
    el.style.height = 'auto';
    el.style.height = `${String(el.scrollHeight)}px`;
  }, [yaml]);

  // A `viewer` can perform no mutation at all, so there is nothing to show.
  if (!permissions.mutate) return null;

  const parsed = validation?.parsed;
  const nodes: DagNode[] = (parsed?.steps ?? []).map((step) => ({
    id: step.id,
    type: step.type,
    agent: step.agent,
    needs: step.needs,
  }));

  const installed = new Set((workflows.data ?? []).map((entry) => entry.name));
  const proposed = parsed === undefined ? '' : freeWorkflowName(parsed.name, installed);
  const renamed = proposed !== '' && parsed !== undefined && proposed !== parsed.name;

  const generate = (again: boolean): void => {
    setSavedName(null);
    draft.mutate(
      {
        prompt: request,
        ...(agent === '' ? {} : { agent }),
        ...(again && yaml !== '' ? { previousYaml: yaml } : {}),
        ...(again && complement.trim() !== '' ? { complement } : {}),
      },
      {
        onSuccess: (value) => {
          setResult(value);
          setYaml(value.yaml ?? '');
          setValidation(value.validation ?? null);
          setComplement('');
        },
      },
    );
  };

  const commit = (): void => {
    if (proposed === '') return;
    const document = withWorkflowName(yaml, proposed);
    save.mutate(
      { name: proposed, yaml: document },
      {
        onSuccess: (value) => {
          if (!value.ok) return;
          setSavedName(value.name ?? proposed);
          setYaml(document);
        },
      },
    );
  };

  return (
    <Card data-testid="workflow-draft-card">
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <Sparkles className="h-4 w-4" aria-hidden="true" />
          Décrire un workflow
        </CardTitle>
        <CardDescription>
          Écrivez ce que vous voudriez automatiser. Un agent en rédige la définition, vous la
          relisez, et rien ne s’enregistre sans votre clic.
        </CardDescription>
      </CardHeader>

      <CardContent className="space-y-3">
        <label className="sr-only" htmlFor="workflow-draft-prompt">
          Ce que le workflow doit faire
        </label>
        <Textarea
          id="workflow-draft-prompt"
          data-testid="workflow-draft-prompt"
          rows={3}
          maxLength={REQUEST_MAX_CHARS}
          placeholder={PLACEHOLDER}
          value={request}
          onChange={(event) => {
            setRequest(event.target.value);
          }}
        />

        <div className="flex flex-wrap items-end gap-2">
          <Button
            type="button"
            data-testid="workflow-draft-generate"
            disabled={request.trim().length === 0 || draft.isPending}
            onClick={() => {
              generate(false);
            }}
          >
            Générer
          </Button>
          <SelectFilter
            id="workflow-draft-agent"
            label="Rédigé par"
            value={agent}
            anyLabel="premier agent disponible"
            width="w-56"
            options={(agents.data ?? [])
              .filter((entry) => entry.host.alive && entry.suspended === null)
              .map((entry) => ({ value: entry.name, label: entry.name }))}
            onChange={setAgent}
          />
          {draft.isPending ? (
            <p
              className="text-sm text-muted-foreground"
              aria-live="polite"
              data-testid="workflow-draft-progress"
            >
              {agent === '' ? 'Un agent rédige' : `${agent} rédige`}… {elapsedText(elapsed)}
            </p>
          ) : null}
        </div>

        {draft.error !== null && !draft.isPending ? (
          <p className="text-sm text-destructive" role="alert" data-testid="workflow-draft-error">
            {failureText(draft.error)}
          </p>
        ) : null}

        {result !== null && !draft.isPending ? (
          <div className="space-y-3 border-t pt-3" data-testid="workflow-draft-result">
            <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
              <Badge variant="outline">rédigé par {result.agent ?? 'un agent'}</Badge>
              {result.costUsd === undefined ? null : (
                <span>coût du tour : {usdText(result.costUsd)}</span>
              )}
              {result.retried === true ? <span>une reprise a été nécessaire</span> : null}
            </div>

            {result.explanation === undefined || result.explanation === '' ? null : (
              <p className="text-sm" data-testid="workflow-draft-explanation">
                {result.explanation}
              </p>
            )}

            {(result.questions ?? []).length === 0 ? null : (
              <div
                className="rounded-md border border-warn/40 bg-warn/10 p-3"
                data-testid="workflow-draft-questions"
              >
                <p className="text-sm font-medium">
                  Ce que l’agent a supposé — vérifiez avant d’enregistrer :
                </p>
                <ul className="mt-1 list-disc space-y-0.5 pl-5 text-sm">
                  {(result.questions ?? []).map((question, index) => (
                    <li key={index}>{question}</li>
                  ))}
                </ul>
              </div>
            )}

            <label className="sr-only" htmlFor="workflow-draft-yaml">
              Définition YAML proposée
            </label>
            <Textarea
              id="workflow-draft-yaml"
              ref={growRef}
              data-testid="workflow-draft-yaml"
              spellCheck={false}
              value={yaml}
              className="min-h-[16rem] resize-y overflow-hidden font-mono text-xs"
              onChange={(event) => {
                setYaml(event.target.value);
              }}
            />

            <div aria-live="polite" className="min-h-[1.5rem]">
              {validation === null ? (
                <span className="text-xs text-muted-foreground">Validation en cours…</span>
              ) : validation.ok ? (
                <Badge variant="ok" data-testid="workflow-draft-valid">
                  Définition valide · {String(validation.parsed?.steps.length ?? 0)} étape(s)
                </Badge>
              ) : (
                <div className="space-y-2 rounded-md border border-destructive/40 bg-destructive/10 p-3">
                  <p className="text-sm font-medium">
                    {validation.issues.length} erreur(s) — rien n’a été enregistré.
                  </p>
                  <IssueList issues={validation.issues} />
                </div>
              )}
            </div>

            {nodes.length === 0 ? null : <WorkflowDag nodes={nodes} />}

            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                data-testid="workflow-draft-save"
                disabled={!canAdmin || validation?.ok !== true || save.isPending}
                onClick={() => {
                  setConfirming(true);
                }}
              >
                Enregistrer
              </Button>
              {savedName === null ? null : (
                <Button asChild variant="outline" data-testid="workflow-draft-open">
                  <Link to={`/workflows/${encodeURIComponent(savedName)}`}>
                    Ouvrir dans Workflows
                  </Link>
                </Button>
              )}
              {!canAdmin ? (
                <span className="text-xs text-muted-foreground">{ADMIN_ONLY_REASON}</span>
              ) : renamed ? (
                <span className="text-xs text-muted-foreground">
                  « {parsed?.name} » existe déjà : sera enregistré sous « {proposed} ».
                </span>
              ) : null}
            </div>

            <div className="space-y-2 border-t pt-3">
              <label className="text-sm font-medium" htmlFor="workflow-draft-complement">
                Reprendre avec une précision
              </label>
              <Textarea
                id="workflow-draft-complement"
                data-testid="workflow-draft-complement"
                rows={2}
                maxLength={REQUEST_MAX_CHARS}
                placeholder="Envoie plutôt sur Slack, et laisse 24 h pour valider."
                value={complement}
                onChange={(event) => {
                  setComplement(event.target.value);
                }}
              />
              <Button
                type="button"
                variant="outline"
                data-testid="workflow-draft-regenerate"
                disabled={draft.isPending}
                onClick={() => {
                  generate(true);
                }}
              >
                Régénérer
              </Button>
              <p className="text-xs text-muted-foreground">
                La demande d’origine, la version ci-dessus et cette précision sont renvoyées
                ensemble à l’agent. Chaque génération est un tour payé sur son budget.
              </p>
            </div>
          </div>
        ) : null}
      </CardContent>

      <AlertDialog open={confirming} onOpenChange={setConfirming}>
        <AlertDialogContent data-testid="workflow-draft-save-dialog">
          <AlertDialogHeader>
            <AlertDialogTitle>Enregistrer « {proposed} » ?</AlertDialogTitle>
            <AlertDialogDescription>
              La définition est écrite dans le registre, désactivée si le document le dit. Relisez
              les questions de l’agent : rien ne partira à un destinataire que vous n’avez pas
              vérifié. Vous pourrez la modifier et l’activer depuis la page Workflows.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Annuler</AlertDialogCancel>
            <AlertDialogAction
              data-testid="workflow-draft-save-confirm"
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
