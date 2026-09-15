/**
 * The compact filter / pagination / export controls shared by every list on
 * the dashboard (lot « P2/P3 » §2): Activité, Journal de Supervision,
 * historique des Approbations.
 *
 * One implementation, four screens. Four hand-written filter bars would drift
 * within a week — different labels for the same idea, a date input that
 * accepts a format the next one rejects, an export button that assembles its
 * file client-side on one page and hits the route on another.
 *
 * TWO RULES BAKED IN HERE:
 *
 *  - **"Charger plus", not page numbers.** These lists are read newest-first
 *    and grow at the top while they are being read; a page 3 that means
 *    something different every ten seconds is worse than a growing window.
 *    So the page size grows and the offset stays at 0.
 *  - **Export goes through the ROUTE.** What lands on disk must be the full
 *    filtered set, not whatever the table happened to have loaded. The token
 *    travels as a header (see `api/client.ts`), which a plain `<a href>`
 *    navigation would not send, so the bytes are fetched and handed to the
 *    browser as a blob — exactly what the audit export already does.
 */
import { useState } from 'react';
import { Download } from 'lucide-react';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { apiFetchBlob, type QueryParams } from '@/api/client';

/** Sentinel for "no filter" — a `<SelectItem>` cannot carry an empty value. */
export const ANY_VALUE = '__any__';

/** A single row of controls, wrapping on a narrow viewport instead of overflowing. */
export function FilterBar({ children }: { children: React.ReactNode }): JSX.Element {
  return <div className="flex flex-wrap items-end gap-3">{children}</div>;
}

/**
 * The `since`/`until` window, as two `datetime-local` inputs.
 *
 * `datetime-local` yields a LOCAL wall-clock string (`2026-09-08T14:30`) while
 * every timestamp in this product is ISO-8601 UTC, so the value is converted
 * here rather than at four call sites — a filter that silently shifts by the
 * operator's timezone offset is the kind of bug that looks like missing data.
 */
export function DateRangeFilter({
  idPrefix,
  since,
  until,
  onChange,
}: {
  idPrefix: string;
  since: string;
  until: string;
  onChange: (next: { since: string; until: string }) => void;
}): JSX.Element {
  return (
    <>
      <div className="grid gap-1.5">
        <Label htmlFor={`${idPrefix}-since`} className="text-xs">
          Depuis
        </Label>
        <Input
          id={`${idPrefix}-since`}
          type="datetime-local"
          className="h-8 w-52"
          value={isoToLocalInput(since)}
          onChange={(e) => {
            onChange({ since: localInputToIso(e.target.value), until });
          }}
        />
      </div>
      <div className="grid gap-1.5">
        <Label htmlFor={`${idPrefix}-until`} className="text-xs">
          Jusqu’à
        </Label>
        <Input
          id={`${idPrefix}-until`}
          type="datetime-local"
          className="h-8 w-52"
          value={isoToLocalInput(until)}
          onChange={(e) => {
            onChange({ since, until: localInputToIso(e.target.value) });
          }}
        />
      </div>
    </>
  );
}

/** `2026-09-08T12:30:00.000Z` → `2026-09-08T14:30` in the viewer's own timezone. */
function isoToLocalInput(iso: string): string {
  if (iso.length === 0) return '';
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return '';
  const date = new Date(parsed);
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${String(date.getFullYear())}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** `2026-09-08T14:30` (local) → an ISO-8601 UTC instant, or `''` when cleared. */
function localInputToIso(local: string): string {
  if (local.length === 0) return '';
  const parsed = Date.parse(local);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : '';
}

/** A labelled `<Select>` whose "no filter" entry is {@link ANY_VALUE}. */
export function SelectFilter({
  id,
  label,
  value,
  anyLabel,
  options,
  width = 'w-44',
  onChange,
}: {
  id: string;
  label: string;
  /** `''` means "no filter"; the sentinel is an implementation detail of this component. */
  value: string;
  anyLabel: string;
  options: readonly { value: string; label: string }[];
  width?: string;
  onChange: (value: string) => void;
}): JSX.Element {
  return (
    <div className="grid gap-1.5">
      <Label htmlFor={id} className="text-xs">
        {label}
      </Label>
      <Select
        value={value.length > 0 ? value : ANY_VALUE}
        onValueChange={(next) => {
          onChange(next === ANY_VALUE ? '' : next);
        }}
      >
        <SelectTrigger id={id} className={`h-8 ${width}`}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value={ANY_VALUE}>{anyLabel}</SelectItem>
          {options.map((option) => (
            <SelectItem key={option.value} value={option.value}>
              {option.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}

/**
 * "Exporter" — fetches the route with `?format=` and hands the bytes to the
 * browser. `params` MUST carry the same filters the table is showing, minus
 * `offset`/`limit`: the file is the filtered set, never the page.
 */
export function ExportButton({
  path,
  params,
  filename,
  testId,
}: {
  path: string;
  params: QueryParams;
  /** Without extension — the server names the file, this is only the fallback. */
  filename: string;
  testId?: string;
}): JSX.Element {
  const [busy, setBusy] = useState(false);
  const [format, setFormat] = useState<'ndjson' | 'csv'>('csv');

  return (
    <div className="grid gap-1.5">
      <Label htmlFor={`${filename}-format`} className="text-xs">
        Export
      </Label>
      <div className="flex gap-2">
        <Select
          value={format}
          onValueChange={(next) => {
            setFormat(next as 'ndjson' | 'csv');
          }}
        >
          <SelectTrigger id={`${filename}-format`} className="h-8 w-24">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="csv">CSV</SelectItem>
            <SelectItem value="ndjson">NDJSON</SelectItem>
          </SelectContent>
        </Select>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="h-8"
          disabled={busy}
          {...(testId !== undefined ? { 'data-testid': testId } : {})}
          onClick={() => {
            setBusy(true);
            void apiFetchBlob(path, { params: { ...params, format } })
              .then((blob) => {
                const url = URL.createObjectURL(blob);
                const link = document.createElement('a');
                link.href = url;
                link.download = `${filename}.${format}`;
                link.click();
                URL.revokeObjectURL(url);
              })
              .catch((error: unknown) => {
                toast.error(error instanceof Error ? error.message : 'export impossible');
              })
              .finally(() => {
                setBusy(false);
              });
          }}
        >
          <Download className="mr-1.5 h-4 w-4" aria-hidden="true" />
          Exporter
        </Button>
      </div>
    </div>
  );
}

/**
 * "Charger plus", plus the count that makes it honest.
 *
 * `total` is what the server matched; `loaded` is what is on screen. When the
 * server could not tell us a total (an older one, or a route that only knows
 * it was cut short) the button still works and the label says "au moins".
 */
export function LoadMore({
  loaded,
  total,
  truncated,
  pending,
  onMore,
}: {
  loaded: number;
  total?: number | undefined;
  truncated: boolean;
  pending: boolean;
  onMore: () => void;
}): JSX.Element {
  const exhausted = total !== undefined ? loaded >= total : !truncated;
  return (
    <div className="flex items-center justify-between gap-3 text-sm text-muted-foreground">
      <span className="tabular-nums">
        {total !== undefined
          ? `${String(loaded)} sur ${String(total)}`
          : `${String(loaded)}${truncated ? ' (au moins)' : ''}`}
      </span>
      <Button
        type="button"
        variant="outline"
        size="sm"
        data-testid="load-more"
        disabled={exhausted || pending}
        onClick={onMore}
      >
        Charger plus
      </Button>
    </div>
  );
}
