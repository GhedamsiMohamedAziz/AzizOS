/**
 * Text with its http(s) URLs turned into real anchors.
 *
 * Every URL becomes `<a target="_blank" rel="noopener noreferrer">` carrying
 * the GitHub-aware label from `describeUrl` (`repo · PR #2`), with the full
 * URL kept in `title` so hovering still shows where the link goes. Plain text
 * is rendered as text nodes — this component builds an element tree, never an
 * HTML string, so no `dangerouslySetInnerHTML` is involved.
 */
import { describeUrl, splitOnUrls } from '@/lib/links';
import { cn } from '@/lib/utils';

export function ExternalLinkAnchor({
  url,
  label,
  className,
}: {
  url: string;
  label?: string;
  className?: string;
}): JSX.Element {
  return (
    <a
      href={url}
      target="_blank"
      rel="noopener noreferrer"
      title={url}
      className={cn(
        'break-words text-primary underline-offset-4 hover:underline',
        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
        className,
      )}
    >
      {label ?? describeUrl(url).label}
    </a>
  );
}

export function LinkifiedText({ text }: { text: string }): JSX.Element {
  const segments = splitOnUrls(text);
  return (
    <>
      {segments.map((segment, index) =>
        segment.kind === 'text' ? (
          <span key={index}>{segment.value}</span>
        ) : (
          <ExternalLinkAnchor key={index} url={segment.value} />
        ),
      )}
    </>
  );
}
