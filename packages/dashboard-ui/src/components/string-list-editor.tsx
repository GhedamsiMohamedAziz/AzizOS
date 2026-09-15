/**
 * An editable list of short strings — mail senders, auto-send domains.
 *
 * Chips plus one input, rather than a textarea of newline-separated values:
 * these lists are validated ENTRY BY ENTRY server-side (an `allow_senders`
 * typo is a configuration error, not a mailbox that quietly ignores its
 * owner), so the editor has to make "one entry" a visible, removable thing
 * instead of a line in a blob.
 *
 * The component is CONTROLLED and never mutates: it hands the caller a new
 * array. Saving is the caller's business — a list editor that saved on every
 * keystroke would rewrite `agent.yaml` a dozen times per address typed.
 */
import { useState } from 'react';
import { X } from 'lucide-react';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';

export function StringListEditor({
  id,
  label,
  hint,
  placeholder,
  values,
  emptyMessage,
  onChange,
}: {
  id: string;
  label: string;
  hint?: string;
  placeholder?: string;
  values: readonly string[];
  /** Shown instead of chips when the list is empty — an empty list usually MEANS something. */
  emptyMessage: string;
  onChange: (next: string[]) => void;
}): JSX.Element {
  const [draft, setDraft] = useState('');

  const add = (): void => {
    const trimmed = draft.trim();
    if (trimmed === '' || values.includes(trimmed)) {
      setDraft('');
      return;
    }
    onChange([...values, trimmed]);
    setDraft('');
  };

  return (
    <div className="grid gap-2">
      <Label htmlFor={id}>{label}</Label>
      {hint !== undefined ? <p className="text-xs text-muted-foreground">{hint}</p> : null}
      <div className="flex flex-wrap gap-1.5" data-testid={`${id}-chips`}>
        {values.length === 0 ? (
          <span className="text-xs text-muted-foreground">{emptyMessage}</span>
        ) : (
          values.map((value) => (
            <Badge key={value} variant="outline" className="gap-1 font-normal">
              {value}
              <button
                type="button"
                aria-label={`Retirer ${value}`}
                className="ml-0.5 rounded-sm hover:text-destructive"
                onClick={() => {
                  onChange(values.filter((entry) => entry !== value));
                }}
              >
                <X className="h-3 w-3" aria-hidden="true" />
              </button>
            </Badge>
          ))
        )}
      </div>
      <div className="flex gap-2">
        <Input
          id={id}
          className="h-8"
          value={draft}
          {...(placeholder !== undefined ? { placeholder } : {})}
          onChange={(e) => {
            setDraft(e.target.value);
          }}
          onKeyDown={(e) => {
            // Enter adds an entry; it must NOT submit whatever form encloses
            // this editor, which would save a half-typed list.
            if (e.key === 'Enter') {
              e.preventDefault();
              add();
            }
          }}
        />
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="h-8"
          disabled={draft.trim().length === 0}
          onClick={add}
        >
          Ajouter
        </Button>
      </div>
    </div>
  );
}
