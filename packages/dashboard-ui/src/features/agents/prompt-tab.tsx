/**
 * System prompt — persona/voix éditables, historique versionné, aperçu du
 * prompt assemblé.
 *
 * THE EDITOR IS THE POINT OF THE PAGE, so it gets the room: both textareas
 * auto-grow with their content from a `min-h` of 40vh rather than sitting at a
 * fixed `rows`, because a voice guide is a page of prose and editing one
 * through a six-line porthole is how typos survive.
 *
 * THE TOKEN COUNT IS AN APPROXIMATION and says so (`~`): it is `length / 4`,
 * the standard rough ratio, not a tokenizer. Shipping a real tokenizer to the
 * browser to put a number under a textarea would be a megabyte of bundle for a
 * figure whose only job is to answer "is this prompt getting long?".
 *
 * HISTORY IS APPEND-ONLY. « Restaurer » re-saves an old version's text as a
 * NEW version; it never rewrites the trail. That is why the diff shown next to
 * a version compares it against the CURRENT prompt: the operator's real
 * question is "what would change if I clicked this", not "what changed back
 * then".
 */
import { useEffect, useMemo, useRef, useState } from 'react';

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
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Textarea } from '@/components/ui/textarea';
import { EmptyState, QueryState } from '@/components/states';
import { ServerChangedBanner } from '@/components/server-changed-banner';
import { usePersona, usePersonaDiff, usePersonaHistory, usePersonaPreview } from '@/api/queries';
import { useRestorePersona, useSetPersona } from '@/api/mutations';
import { relativeAgo } from '@/lib/format';
import { useServerDraft } from '@/lib/use-server-draft';
import type { AdminDiffBlock } from '@/api/types';
import { Mutating } from '@/features/shell/session';

/** The rough characters-per-token ratio every "≈ tokens" readout in this product uses. */
const CHARS_PER_TOKEN = 4;

function CharCount({ text }: { text: string }): JSX.Element {
  return (
    <span className="text-xs tabular-nums text-muted-foreground">
      {text.length} caractères · ~{Math.ceil(text.length / CHARS_PER_TOKEN)} tokens
    </span>
  );
}

/**
 * A `<Textarea>` that grows with its content instead of scrolling inside a
 * fixed box. The height is recomputed on every value change (reset to `auto`
 * first, so shrinking works as well as growing).
 */
function GrowingTextarea({
  id,
  value,
  onChange,
  className,
}: {
  id: string;
  value: string;
  onChange: (value: string) => void;
  className?: string;
}): JSX.Element {
  const ref = useRef<HTMLTextAreaElement | null>(null);
  useEffect(() => {
    const el = ref.current;
    if (el === null) return;
    el.style.height = 'auto';
    el.style.height = `${String(el.scrollHeight)}px`;
  }, [value]);
  return (
    <Textarea
      id={id}
      ref={ref}
      value={value}
      className={`min-h-[40vh] resize-y overflow-hidden ${className ?? ''}`}
      onChange={(e) => {
        onChange(e.target.value);
      }}
    />
  );
}

/** The pair this editor owns. Compared as a whole: a version moves both at once. */
interface PersonaDraft {
  persona: string;
  voiceMd: string;
}

const samePersona = (a: PersonaDraft, b: PersonaDraft): boolean =>
  a.persona === b.persona && a.voiceMd === b.voiceMd;

const EMPTY_DRAFT: PersonaDraft = { persona: '', voiceMd: '' };

function PersonaCard({ agent }: { agent: string }): JSX.Element {
  const query = usePersona(agent);
  const setPersona = useSetPersona();
  const [note, setNote] = useState('');

  /**
   * The editor's text belongs to the operator; the server value is only ever
   * the base it is compared against. See `lib/use-server-draft.ts` — the seed
   * happens during render, so a refetch (window focus fires one on every click
   * back into the page) can never land between the textarea appearing and its
   * value being set.
   */
  const draft = useServerDraft<PersonaDraft>(
    agent,
    query.data === undefined
      ? undefined
      : { persona: query.data.persona, voiceMd: query.data.voiceMd },
    samePersona,
  );
  const { persona, voiceMd } = draft.value ?? EMPTY_DRAFT;
  const dirty = draft.dirty;

  return (
    <Card>
      <CardHeader>
        <CardTitle>Persona &amp; voix</CardTitle>
        <CardDescription>
          Chaque enregistrement crée une version dans l’historique, restaurable à tout moment.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <QueryState
          isLoading={query.isLoading}
          isPending={query.isPending}
          error={query.error}
          data={query.data}
          errorLabel="Impossible de lire la persona"
          emptyMessage="Aucune persona disponible."
        >
          {() => (
            <>
              {draft.incoming !== undefined ? (
                <ServerChangedBanner
                  what="Cette persona"
                  testId="persona-server-changed"
                  onReload={draft.reload}
                  onKeep={draft.keep}
                />
              ) : null}
              <div className="grid gap-2">
                <div className="flex items-baseline justify-between gap-2">
                  <Label htmlFor="persona-text">Persona</Label>
                  <CharCount text={persona} />
                </div>
                <GrowingTextarea
                  id="persona-text"
                  value={persona}
                  onChange={(value) => {
                    draft.setValue({ persona: value, voiceMd });
                  }}
                />
              </div>
              <div className="grid gap-2">
                <div className="flex items-baseline justify-between gap-2">
                  <Label htmlFor="voice-md">Voix (Markdown)</Label>
                  <CharCount text={voiceMd} />
                </div>
                <GrowingTextarea
                  id="voice-md"
                  value={voiceMd}
                  className="font-mono"
                  onChange={(value) => {
                    draft.setValue({ persona, voiceMd: value });
                  }}
                />
              </div>
              <div className="grid gap-2">
                <Label htmlFor="persona-note">Note de version (facultative)</Label>
                <Input
                  id="persona-note"
                  placeholder="pourquoi ce changement"
                  value={note}
                  onChange={(e) => {
                    setNote(e.target.value);
                  }}
                />
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Mutating>
                  <Button
                    type="button"
                    data-testid="persona-save"
                    disabled={!dirty || setPersona.isPending}
                    onClick={() => {
                      setPersona.mutate(
                        {
                          agent,
                          persona,
                          voiceMd,
                          ...(note.trim() !== '' ? { note: note.trim() } : {}),
                        },
                        {
                          // The save IS the new server state, so the base moves
                          // with it -- the button goes back to disabled without
                          // waiting for the refetch to land.
                          onSuccess: () => {
                            draft.markSaved({ persona, voiceMd });
                            setNote('');
                          },
                        },
                      );
                    }}
                  >
                    Enregistrer
                  </Button>
                </Mutating>
                <Button type="button" variant="ghost" disabled={!dirty} onClick={draft.discard}>
                  Réinitialiser
                </Button>
                {/* Says WHY the button is disabled. A greyed control with no
                    explanation is the single most common way an operator
                    concludes the page is broken. */}
                {!dirty ? (
                  <span className="text-xs text-muted-foreground">
                    Aucune modification à enregistrer.
                  </span>
                ) : null}
              </div>
            </>
          )}
        </QueryState>
      </CardContent>
    </Card>
  );
}

function DiffBlock({ title, block }: { title: string; block: AdminDiffBlock }): JSX.Element {
  if (block.tooLarge) {
    return (
      <div className="space-y-1">
        <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">{title}</p>
        <p className="text-sm text-muted-foreground">
          Texte trop volumineux pour être comparé ligne à ligne.
        </p>
      </div>
    );
  }
  const changed = block.lines.filter((line) => line.kind !== 'keep');
  return (
    <div className="space-y-1">
      <div className="flex items-baseline gap-2">
        <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">{title}</p>
        <span className="text-xs tabular-nums text-muted-foreground">
          +{block.added} / −{block.removed}
        </span>
      </div>
      {changed.length === 0 ? (
        <p className="text-sm text-muted-foreground">Identique.</p>
      ) : (
        <ScrollArea className="max-h-64 rounded-md border">
          <pre className="p-2 font-mono text-xs leading-relaxed">
            {block.lines.map((line, index) => (
              <div
                key={index}
                className={
                  line.kind === 'add'
                    ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                    : line.kind === 'remove'
                      ? 'bg-destructive/15 text-destructive'
                      : 'text-muted-foreground'
                }
              >
                {line.kind === 'add' ? '+' : line.kind === 'remove' ? '−' : ' '} {line.text}
              </div>
            ))}
          </pre>
        </ScrollArea>
      )}
    </div>
  );
}

function HistoryCard({ agent }: { agent: string }): JSX.Element {
  const history = usePersonaHistory(agent);
  const restore = useRestorePersona();
  const [selected, setSelected] = useState<string | null>(null);
  const [confirmRestore, setConfirmRestore] = useState<string | null>(null);

  // A version that vanished (evicted past the cap, or a different agent) must
  // not leave the diff pane pointing at nothing.
  const versions = useMemo(() => history.data?.versions ?? [], [history.data]);
  useEffect(() => {
    if (selected !== null && !versions.some((version) => version.id === selected)) {
      setSelected(null);
    }
  }, [selected, versions]);
  useEffect(() => {
    setSelected(null);
  }, [agent]);

  const diff = usePersonaDiff(agent, selected ?? undefined);

  return (
    <Card>
      <CardHeader>
        <CardTitle>Historique du prompt</CardTitle>
        <CardDescription>
          {history.data === undefined
            ? 'Chaque enregistrement est versionné sur disque.'
            : `Les ${String(history.data.cap)} dernières versions, la plus récente d’abord. La comparaison se fait contre le prompt actuel.`}
        </CardDescription>
      </CardHeader>
      <CardContent>
        <QueryState
          isLoading={history.isLoading}
          error={history.error}
          data={history.data}
          errorLabel="Historique indisponible sur ce serveur"
          emptyMessage="Aucune version enregistrée pour l’instant."
          isEmpty={(data) => data.versions.length === 0}
          rows={4}
        >
          {() => (
            <div className="grid gap-4 md:grid-cols-[16rem_1fr]">
              <ul className="space-y-1" data-testid="persona-history-list">
                {versions.map((version) => (
                  <li key={version.id}>
                    <button
                      type="button"
                      data-testid="persona-version"
                      onClick={() => setSelected(version.id)}
                      className={`w-full rounded-md border p-2 text-left text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                        selected === version.id ? 'border-primary bg-muted/60' : 'hover:bg-muted/40'
                      }`}
                    >
                      <span className="block font-medium" title={version.savedAt}>
                        {relativeAgo(version.savedAt)}
                      </span>
                      <span className="block text-xs text-muted-foreground">
                        {version.actor} · {version.personaChars}+{version.voiceChars} car.
                      </span>
                      {version.note !== undefined ? (
                        <span className="mt-1 block text-xs italic text-muted-foreground">
                          {version.note}
                        </span>
                      ) : null}
                    </button>
                  </li>
                ))}
              </ul>

              <div className="min-w-0 space-y-3">
                {selected === null ? (
                  <EmptyState message="Choisissez une version pour voir ce qu’elle changerait." />
                ) : (
                  <QueryState
                    isLoading={diff.isLoading}
                    error={diff.error}
                    data={diff.data}
                    errorLabel="Impossible de calculer la différence"
                    emptyMessage="Aucune différence."
                    rows={4}
                  >
                    {(data) => (
                      <div className="space-y-3">
                        <div className="flex items-center gap-2">
                          <Badge variant="outline">version → actuel</Badge>
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            data-testid="persona-restore"
                            disabled={restore.isPending}
                            onClick={() => setConfirmRestore(selected)}
                          >
                            Restaurer
                          </Button>
                        </div>
                        <DiffBlock title="Persona" block={data.persona} />
                        <DiffBlock title="Voix" block={data.voice} />
                      </div>
                    )}
                  </QueryState>
                )}
              </div>
            </div>
          )}
        </QueryState>
      </CardContent>

      <AlertDialog
        open={confirmRestore !== null}
        onOpenChange={(open) => {
          if (!open) setConfirmRestore(null);
        }}
      >
        <AlertDialogContent data-testid="persona-restore-dialog">
          <AlertDialogHeader>
            <AlertDialogTitle>Restaurer cette version ?</AlertDialogTitle>
            <AlertDialogDescription>
              Le prompt actuel sera remplacé par celui de cette version — et enregistré comme une
              NOUVELLE version, donc rien n’est perdu : l’état actuel restera restaurable. L’agent
              doit être redéployé pour que le changement prenne effet.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Annuler</AlertDialogCancel>
            <AlertDialogAction
              data-testid="persona-restore-confirm"
              onClick={() => {
                const id = confirmRestore;
                setConfirmRestore(null);
                if (id !== null) restore.mutate({ agent, id });
              }}
            >
              Restaurer
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Card>
  );
}

function PreviewCard({ agent }: { agent: string }): JSX.Element {
  const [enabled, setEnabled] = useState(false);
  const query = usePersonaPreview(agent, enabled);

  return (
    <Card>
      <CardHeader>
        <CardTitle>Aperçu du prompt</CardTitle>
        <CardDescription>
          Aperçu exact du prompt assemblé par le runtime ; les blocs qui n'existent que dans une
          session vivante sont marqués par un placeholder.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <Button
          type="button"
          variant="outline"
          onClick={() => {
            setEnabled(true);
          }}
        >
          Générer l'aperçu
        </Button>
        {enabled ? (
          <QueryState
            isLoading={query.isLoading}
            error={query.error}
            data={query.data}
            errorLabel="Impossible de générer l'aperçu"
            emptyMessage="Aucun aperçu disponible."
          >
            {(data) => (
              <ScrollArea className="h-96 rounded-md border">
                <pre className="whitespace-pre-wrap p-4 font-mono text-xs">{data.prompt}</pre>
              </ScrollArea>
            )}
          </QueryState>
        ) : null}
      </CardContent>
    </Card>
  );
}

export function PromptTab({ agent }: { agent: string }): JSX.Element {
  return (
    <div className="space-y-4">
      <div className="grid gap-4 lg:grid-cols-2">
        <PersonaCard agent={agent} />
        <PreviewCard agent={agent} />
      </div>
      <HistoryCard agent={agent} />
    </div>
  );
}
