/**
 * Turning Slack channel IDs into channel NAMES, for display only.
 *
 * `agent.yaml` stores channels as ids (`C0123ABCD`) because that is what
 * survives a rename; a human reading a dashboard wants `#produit`. Slack is
 * the only place that mapping exists, so it has to be fetched -- once -- and
 * remembered.
 *
 * ## Three rules this module exists to enforce
 *
 * 1. **NEVER on a poll.** `/api/config-summary` is refetched every ten
 *    seconds by every open tab. Calling `conversations.info` from it would
 *    turn one dashboard into a few thousand Slack API calls a day and get the
 *    workspace rate-limited. Resolution happens only when a caller explicitly
 *    asks for it ({@link resolveChannelNames}); every other read is served
 *    from the cache alone ({@link readChannelNameCache}).
 * 2. **A 24 h disk cache**, `$AZIZ_HOME/cache/slack-channels.json`, so a
 *    dashboard restart does not re-ask for names that have not changed. A
 *    channel is renamed a handful of times in its life; a day of staleness on
 *    a display label costs nothing.
 * 3. **Never a failure.** No token, no network, a Slack error, a
 *    `channel_not_found` -- every one of them resolves to "no name", and the
 *    caller shows the id, which is what it showed before this module existed.
 *
 * ## Why this package writes a file at all
 *
 * `packages/web` is otherwise strictly read-only over `$AZIZ_HOME` (see
 * `dashboard-server.ts`'s module doc): every mutation goes through the
 * injected `AdminActions`. This cache is the one deliberate exception, and it
 * is a narrow one: it lives in its OWN directory (`cache/`), it holds nothing
 * but public display labels, and deleting the whole directory costs a few
 * API calls and nothing else. It is not agent state, and no agent, host or
 * CLI ever reads it.
 */

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/** How long a resolved name is trusted before it is asked for again. */
export const CHANNEL_CACHE_TTL_MS = 24 * 60 * 60 * 1000;

/** Bound on one `conversations.info` call -- a slow Slack must never hang a request. */
const SLACK_TIMEOUT_MS = 5_000;

/**
 * Bound on how many ids one request may resolve over the network. A config
 * with fifty channels is a configuration mistake, not a reason to make fifty
 * serial HTTP calls inside one dashboard request.
 */
const RESOLVE_MAX_PER_REQUEST = 20;

interface CacheEntry {
  /** The channel's name WITHOUT its leading `#`, or `null` for "Slack does not know this id". */
  name: string | null;
  /** Epoch ms of the resolution. */
  at: number;
}

type CacheFile = Record<string, CacheEntry>;

function cachePath(azizHome: string): string {
  return join(azizHome, 'cache', 'slack-channels.json');
}

/** The cache as it is on disk. A missing or corrupt file reads as empty. */
async function readCacheFile(azizHome: string): Promise<CacheFile> {
  try {
    const parsed: unknown = JSON.parse(await readFile(cachePath(azizHome), 'utf8'));
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {};
    const out: CacheFile = {};
    for (const [id, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value !== 'object' || value === null) continue;
      const entry = value as Record<string, unknown>;
      const name = entry['name'];
      const at = entry['at'];
      if ((typeof name === 'string' || name === null) && typeof at === 'number') {
        out[id] = { name, at };
      }
    }
    return out;
  } catch {
    return {};
  }
}

async function writeCacheFile(azizHome: string, cache: CacheFile): Promise<void> {
  const target = cachePath(azizHome);
  await mkdir(join(azizHome, 'cache'), { recursive: true, mode: 0o700 });
  const tmp = `${target}.tmp-${String(process.pid)}-${String(Date.now())}`;
  await writeFile(tmp, `${JSON.stringify(cache, null, 2)}\n`, { mode: 0o600 });
  await rename(tmp, target);
}

/**
 * The names already known for `ids`, from the cache alone -- NO network, ever.
 * This is what a polled read calls. An id with no fresh entry is simply absent
 * from the result, and the caller shows the id.
 */
export async function readChannelNameCache(
  azizHome: string,
  ids: readonly string[],
  now: number = Date.now(),
): Promise<Record<string, string>> {
  if (ids.length === 0) return {};
  const cache = await readCacheFile(azizHome);
  const out: Record<string, string> = {};
  for (const id of ids) {
    const entry = cache[id];
    if (entry === undefined || now - entry.at > CHANNEL_CACHE_TTL_MS) continue;
    if (entry.name !== null) out[id] = entry.name;
  }
  return out;
}

/** One `conversations.info` call. Never throws: an unresolvable id answers `null`. */
async function fetchChannelName(id: string, botToken: string): Promise<string | null> {
  try {
    const response = await fetch(
      `https://slack.com/api/conversations.info?channel=${encodeURIComponent(id)}`,
      {
        headers: { authorization: `Bearer ${botToken}` },
        signal: AbortSignal.timeout(SLACK_TIMEOUT_MS),
      },
    );
    const body = (await response.json()) as {
      ok?: boolean;
      channel?: { name?: unknown };
    };
    if (body.ok !== true || typeof body.channel?.name !== 'string') return null;
    return body.channel.name;
  } catch {
    return null;
  }
}

/**
 * Resolve `ids` to names, asking Slack only for the ones the cache cannot
 * answer, and writing whatever it learned back.
 *
 * Called ON DEMAND only (`/api/config-summary?resolveChannels=1`), never from
 * a polling read -- see rule 1 in the module doc.
 *
 * A negative result (`channel_not_found`, a private channel the bot is not in)
 * is cached too, as `null`: re-asking Slack every 10 s for an id it has
 * already refused is exactly the traffic this cache exists to avoid.
 */
export async function resolveChannelNames(
  azizHome: string,
  ids: readonly string[],
  botToken: string,
  now: number = Date.now(),
): Promise<Record<string, string>> {
  if (ids.length === 0) return {};
  const cache = await readCacheFile(azizHome);
  const stale = [...new Set(ids)].filter((id) => {
    const entry = cache[id];
    return entry === undefined || now - entry.at > CHANNEL_CACHE_TTL_MS;
  });

  let changed = false;
  for (const id of stale.slice(0, RESOLVE_MAX_PER_REQUEST)) {
    cache[id] = { name: await fetchChannelName(id, botToken), at: now };
    changed = true;
  }
  if (changed) {
    // Best-effort: a cache that could not be written costs API calls next
    // time, never a failed request.
    await writeCacheFile(azizHome, cache).catch(() => undefined);
  }

  const out: Record<string, string> = {};
  for (const id of ids) {
    const entry = cache[id];
    if (entry?.name != null) out[id] = entry.name;
  }
  return out;
}
