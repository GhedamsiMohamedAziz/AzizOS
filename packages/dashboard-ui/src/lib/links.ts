/**
 * URL detection and GitHub-aware labelling.
 *
 * PORTED FROM `packages/web/src/page.ts` (`URL_RE`, `describeUrl`,
 * `linkifyInto`, `extractUrls`), keeping the same labels: a GitHub pull
 * request reads `repo · PR #2`, an issue `repo · issue #48`, a commit
 * `repo · commit 3ff8e28`, and anything else `host` + a shortened path.
 *
 * Everything here works on STRINGS and returns DATA — the rendering lives in
 * `@/components/linkified-text`, which builds real `<a>` elements. No HTML is
 * ever assembled as a string, so there is no `dangerouslySetInnerHTML`
 * anywhere in the linkifying path.
 */

/**
 * http(s) URLs only — never `javascript:`, never a scheme-relative `//host`.
 * The character class stops before the punctuation that usually CLOSES a URL
 * in prose (`)`, `]`, quotes, `<`, `>`), so "voir (https://x/y)" links `y`
 * and not `y)`.
 */
const URL_PATTERN = String.raw`https?:\/\/[^\s<>"')\]]+`;

/** A fresh matcher per call: a shared `g` regex carries `lastIndex` between calls. */
function urlMatcher(): RegExp {
  return new RegExp(URL_PATTERN, 'g');
}

export type UrlKind = 'pull' | 'issues' | 'commit' | 'link';

export interface UrlDescription {
  /** Human label, e.g. `aziz · PR #2`. */
  label: string;
  kind: UrlKind;
}

const GITHUB_RE = /^https?:\/\/github\.com\/([^/]+)\/([^/]+)\/(pull|issues|commit)\/([^/?#]+)/;

/** Short French badge text for a link kind. */
export const URL_KIND_LABELS: Record<UrlKind, string> = {
  pull: 'PR',
  issues: 'issue',
  commit: 'commit',
  link: 'lien',
};

export function describeUrl(url: string): UrlDescription {
  const match = GITHUB_RE.exec(url);
  if (match !== null) {
    const repo = match[2] ?? '';
    const kind = (match[3] ?? 'link') as UrlKind;
    const ref = match[4] ?? '';
    const suffix =
      kind === 'pull'
        ? `PR #${ref}`
        : kind === 'issues'
          ? `issue #${ref}`
          : `commit ${ref.slice(0, 7)}`;
    return { label: `${repo} · ${suffix}`, kind };
  }
  try {
    const parsed = new URL(url);
    const path = parsed.pathname.length > 32 ? `${parsed.pathname.slice(0, 29)}…` : parsed.pathname;
    return { label: `${parsed.host}${path}`, kind: 'link' };
  } catch {
    return { label: url, kind: 'link' };
  }
}

/** One piece of a linkified string: either plain text, or a URL to turn into an anchor. */
export type TextSegment = { kind: 'text'; value: string } | { kind: 'url'; value: string };

/** Split `text` into alternating plain-text and URL segments, in order. */
export function splitOnUrls(text: string): TextSegment[] {
  const segments: TextSegment[] = [];
  const value = text;
  const re = urlMatcher();
  let last = 0;
  let match: RegExpExecArray | null;
  while ((match = re.exec(value)) !== null) {
    if (match.index > last) {
      segments.push({ kind: 'text', value: value.slice(last, match.index) });
    }
    segments.push({ kind: 'url', value: match[0] });
    last = match.index + match[0].length;
  }
  if (last < value.length) segments.push({ kind: 'text', value: value.slice(last) });
  return segments;
}

/** Every http(s) URL found across `texts`, deduplicated, in first-seen order. */
export function extractUrls(texts: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const text of texts) {
    const re = urlMatcher();
    let match: RegExpExecArray | null;
    while ((match = re.exec(text)) !== null) {
      if (!seen.has(match[0])) {
        seen.add(match[0]);
        out.push(match[0]);
      }
    }
  }
  return out;
}
