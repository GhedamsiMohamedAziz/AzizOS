/**
 * A block of text that shows its first few lines and folds the rest behind a
 * toggle.
 *
 * Built for the approvals history's "Commande" column, where a value is
 * usually one line and occasionally a here-doc: truncating everything to one
 * line hides what the operator came for, and showing everything makes a
 * fifty-row table unreadable. So three lines, then a toggle.
 *
 * The fold is done with `-webkit-line-clamp` rather than by cutting the string:
 * the FULL text stays in the DOM, so browser search finds it and a copy/paste
 * of the expanded block is the real command, not an ellipsis.
 */
import { useState } from 'react';

import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';

/** Lines shown before the fold. */
const CLAMP_LINES = 3;

export function CollapsibleText({
  text,
  className,
  testId,
}: {
  text: string;
  className?: string;
  testId?: string;
}): JSX.Element {
  const [expanded, setExpanded] = useState(false);
  // A cheap, honest lower bound on "will this need folding": either it already
  // has newlines, or it is long enough that three rendered lines cannot hold
  // it. Getting this slightly wrong only costs a toggle that reveals nothing.
  const foldable = text.includes('\n') || text.length > 160;

  return (
    <div className="min-w-0">
      <p
        className={cn('whitespace-pre-wrap break-words', className)}
        {...(testId !== undefined ? { 'data-testid': testId } : {})}
        {...(!expanded && foldable
          ? {
              style: {
                display: '-webkit-box',
                WebkitBoxOrient: 'vertical' as const,
                WebkitLineClamp: CLAMP_LINES,
                overflow: 'hidden',
              },
            }
          : {})}
      >
        {text}
      </p>
      {foldable ? (
        <Button
          type="button"
          variant="link"
          size="sm"
          className="h-auto p-0 text-xs"
          aria-expanded={expanded}
          onClick={() => {
            setExpanded((v) => !v);
          }}
        >
          {expanded ? 'Replier' : 'Tout afficher'}
        </Button>
      ) : null}
    </div>
  );
}
