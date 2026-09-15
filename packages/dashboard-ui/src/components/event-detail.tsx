/**
 * The one shared renderer for "an event's detail cell": a plain-French title,
 * a row of compact chips, and — on demand — the exact raw JSON. Same contract
 * as the legacy page's `eventDetailNode`: a curly brace never reaches the
 * always-visible line.
 *
 * TWO FIXES FROM THE LOT « P2/P3 » §4 PASS:
 *
 *  - **One toggle per LIST, not per row.** A journal page of fifty events used
 *    to carry fifty identical `{}` buttons, which is fifty pieces of furniture
 *    for one decision ("show me the payloads"). Wrapping a list in
 *    {@link EventDetailList} gives it a single toggle that every row inside
 *    obeys. A detail rendered on its own (a card, a sheet) still gets its own
 *    button — there is no list to hang a shared one off.
 *  - **No empty `{}`.** An event whose payload is empty rendered a lone `{}`
 *    under its title, which reads as "something is missing" rather than
 *    "there is nothing to show". Now nothing is shown at all.
 */
import { Braces } from 'lucide-react';
import { createContext, useContext, useState } from 'react';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { describeEvent, eventChipValueText, eventRawText } from '@/lib/describe-event';

/**
 * Set by {@link EventDetailList}: when present, rows do NOT render their own
 * toggle and follow the list's shared one instead.
 */
const RawVisibleContext = createContext<boolean | null>(null);

/**
 * A list of {@link EventDetail}s under ONE "JSON brut" toggle.
 *
 * `children` is whatever renders the rows (a `<Table>`, a `<ul>`, anything):
 * this component only owns the toggle and the shared flag, so it composes with
 * every layout already in the dashboard instead of imposing one.
 */
export function EventDetailList({ children }: { children: React.ReactNode }): JSX.Element {
  const [rawVisible, setRawVisible] = useState(false);
  return (
    <RawVisibleContext.Provider value={rawVisible}>
      <div className="space-y-2">
        <div className="flex justify-end">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-7 gap-1.5 text-xs"
            data-testid="raw-json-toggle"
            aria-pressed={rawVisible}
            onClick={() => {
              setRawVisible((v) => !v);
            }}
          >
            <Braces className="h-3.5 w-3.5" aria-hidden="true" />
            {rawVisible ? 'Masquer le JSON brut' : 'JSON brut'}
          </Button>
        </div>
        {children}
      </div>
    </RawVisibleContext.Provider>
  );
}

export interface EventDetailProps {
  type: string;
  /** Whatever the server sent: normally its truncated `JSON.stringify` string. */
  data: unknown;
}

/** `true` when the payload carries nothing worth a `<pre>` block. */
function isEmptyPayload(text: string): boolean {
  const trimmed = text.trim();
  return trimmed === '' || trimmed === '{}' || trimmed === 'null' || trimmed === 'undefined';
}

export function EventDetail({ type, data }: EventDetailProps): JSX.Element {
  const shared = useContext(RawVisibleContext);
  const [ownRawVisible, setOwnRawVisible] = useState(false);
  const info = describeEvent(type, data);
  const rawText = eventRawText(info.raw);
  const hasPayload = !isEmptyPayload(rawText);
  const rawVisible = shared ?? ownRawVisible;

  return (
    <div className="min-w-0">
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="text-sm">{info.title}</span>
        {info.chips.map((chip) => {
          const formatted = eventChipValueText(chip.value);
          return (
            <Badge
              key={chip.key}
              variant="outline"
              className="font-normal"
              {...(formatted.title !== undefined ? { title: formatted.title } : {})}
            >
              {chip.key} : {formatted.text}
            </Badge>
          );
        })}
        {/* Standalone only: inside a list the toggle lives on the list. And
            never at all when there is no payload to reveal. */}
        {shared === null && hasPayload ? (
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="h-6 w-6 shrink-0"
            aria-label="Afficher le JSON brut"
            aria-expanded={ownRawVisible}
            title="JSON brut"
            onClick={() => {
              setOwnRawVisible((v) => !v);
            }}
          >
            <Braces className="h-3.5 w-3.5" />
          </Button>
        ) : null}
      </div>
      {rawVisible && hasPayload ? (
        <pre className="mt-2 max-h-64 overflow-auto rounded-md bg-muted p-2 font-mono text-xs">
          {rawText}
        </pre>
      ) : null}
    </div>
  );
}
