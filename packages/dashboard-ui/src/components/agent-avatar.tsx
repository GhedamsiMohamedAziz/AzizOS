/**
 * An agent's face: its generated `avatar.svg` when the server has one, the
 * coloured initial from `lib/avatar.ts` when it does not.
 *
 * WHY A FALLBACK AND NOT A PLACEHOLDER. An agent created before avatars, or
 * one whose `avatar.svg` was deleted, must still be identifiable at a glance
 * in a roster of a dozen — and `avatarColor` already gives every name a stable
 * colour used by the cost chart and the kanban. So the fallback is not a grey
 * box, it is the SAME identity mark the rest of the dashboard uses, which
 * keeps one agent one colour everywhere.
 *
 * ## Two things this component deliberately does NOT do
 *
 * **It never fetches speculatively.** `GET /api/agents` already says whether
 * an agent has an avatar (`hasAvatar`), so a fetch only happens when there is
 * something to fetch. Asking first and handling the 404 was the obvious
 * version, and it made every render of every agent without an avatar log a
 * browser console error — the Playwright live smoke caught exactly that. It
 * also means a bundle talking to an OLDER server (no `hasAvatar`, no avatar
 * route) simply shows the coloured initial and puts nothing on the wire.
 *
 * **It never uses a `blob:` URL.** The dashboard's Content-Security-Policy is
 * `img-src 'self' data:`, so an object URL is blocked outright (also caught by
 * the Playwright suite). The SVG is therefore inlined as a `data:` URI, which
 * the policy allows — and an `<img>` never executes script inside an SVG,
 * whatever a future avatar generator writes into it.
 *
 * The bytes travel through the normal API client, so an avatar authenticates
 * with the `x-aziz-token` header exactly like every other request — the token
 * never goes back into a URL.
 */
import { useEffect, useState } from 'react';

import { apiFetchBlob } from '@/api/client';
import { useAgents } from '@/api/queries';
import { avatarColor, avatarInitial } from '@/lib/avatar';
import { cn } from '@/lib/utils';

/** Pixel size presets, so a roster row and a page header cannot drift apart. */
const SIZES = {
  sm: 'h-5 w-5 text-[10px]',
  md: 'h-8 w-8 text-xs',
  lg: 'h-10 w-10 text-sm',
} as const;

/**
 * One in-flight (or resolved) fetch per agent, shared by every avatar on the
 * page. An agent appears in the roster, in a header, beside a PR and on three
 * event rows at once; without this each of those is its own request.
 *
 * Keyed by name and never invalidated: an avatar only changes when a human
 * regenerates it, and that reloads the view.
 */
const dataUriCache = new Map<string, Promise<string>>();

function avatarDataUri(name: string): Promise<string> {
  const cached = dataUriCache.get(name);
  if (cached !== undefined) return cached;
  const promise = apiFetchBlob(`/api/agents/${encodeURIComponent(name)}/avatar`)
    .then((blob) => blob.text())
    .then((svg) => `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`);
  dataUriCache.set(name, promise);
  // A failure must not be remembered forever: drop it so a later render can
  // retry once the agent really does have an avatar.
  void promise.catch(() => dataUriCache.delete(name));
  return promise;
}

export function AgentAvatar({
  name,
  size = 'sm',
  className,
}: {
  name: string;
  size?: keyof typeof SIZES;
  className?: string;
}): JSX.Element {
  // The roster is already polled and cached by React Query, so this adds no
  // request of its own -- it only reads what the page has.
  const agents = useAgents();
  const hasAvatar = agents.data?.find((agent) => agent.name === name)?.hasAvatar === true;
  const [src, setSrc] = useState<string | null>(null);

  useEffect(() => {
    if (!hasAvatar) {
      setSrc(null);
      return;
    }
    let cancelled = false;
    void avatarDataUri(name)
      .then((uri) => {
        if (!cancelled) setSrc(uri);
      })
      .catch(() => {
        // The file vanished between the roster read and this fetch: the
        // coloured initial below is a complete answer, not a degraded one.
        if (!cancelled) setSrc(null);
      });
    return () => {
      cancelled = true;
    };
  }, [name, hasAvatar]);

  const shared = cn('shrink-0 rounded-full object-cover', SIZES[size], className);

  if (src !== null) {
    return (
      <img src={src} alt="" aria-hidden="true" className={shared} data-testid="agent-avatar" />
    );
  }
  return (
    <span
      aria-hidden="true"
      data-testid="agent-avatar"
      className={cn(shared, 'flex items-center justify-center font-semibold text-white')}
      style={{ backgroundColor: avatarColor(name) }}
    >
      {avatarInitial(name)}
    </span>
  );
}
