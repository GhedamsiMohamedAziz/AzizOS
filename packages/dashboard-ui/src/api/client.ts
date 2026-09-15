/**
 * The dashboard's one HTTP door.
 *
 * TOKEN HANDLING — the server (`dashboard-server.ts`'s `resolvePrincipal`)
 * accepts the session token either as `?token=` or as the `x-aziz-token`
 * header, and the two are NOT interchangeable per request: a `?token=` that is
 * present but wrong short-circuits to a 401 and never falls back to the
 * header. So we pick exactly one mechanism and never mix them.
 *
 * We read the token ONCE at module load — from `?token=` in the address bar
 * (that is how the operator arrives, from the URL `aziz dashboard` or `aziz
 * users add` prints) or, failing that, from `sessionStorage` — and then send
 * it only as the `x-aziz-token` HEADER. No API URL this module builds ever
 * carries a `token` query parameter, so the token stays out of every fetch
 * URL, out of any `Referer` (the page is `referrer-policy: no-referrer`
 * anyway), and out of anything a future access log might record.
 *
 * WHY THE URL IS THEN SCRUBBED (lot « Utilisateurs & rôles »). A token sitting
 * in `location.search` survives in the browser history, in a bookmark, and in
 * every screenshot and screen-share of the dashboard — and with several humans
 * on one dashboard, one leaked screenshot is now somebody else's identity, not
 * just "the dashboard token". So the token is captured, moved to
 * `sessionStorage`, and `history.replaceState` rewrites the address bar
 * without it.
 *
 * WHY `sessionStorage` AND NOT `localStorage`. Scrubbing the URL means a
 * reload has nowhere to read the token from unless we keep it somewhere;
 * keeping it in memory alone would log the operator out on every F5, which
 * would turn the scrub into a regression. `sessionStorage` is scoped to the
 * tab and cleared when it closes, so the token does not outlive the session on
 * a shared machine the way a `localStorage` entry would.
 */

/** Thrown for every non-2xx response; carries the server's own French message. */
export class ApiError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

/** Where the token lives between reloads of this tab. See the module doc. */
const STORAGE_KEY = 'aziz.dashboard.token';

/**
 * The session token. Held in a module variable rather than re-read per
 * request, so a later `history.replaceState` (or any hash navigation) cannot
 * silently drop it; `sessionStorage` is only the backing store for a reload.
 */
let sessionToken: string = captureToken();

/**
 * Take the token from `?token=` if the operator arrived with one (and scrub
 * the address bar), otherwise fall back to what this tab already had.
 */
function captureToken(): string {
  let fromUrl: string;
  try {
    fromUrl = new URLSearchParams(window.location.search).get('token') ?? '';
  } catch {
    fromUrl = '';
  }
  if (fromUrl.length > 0) {
    persistToken(fromUrl);
    scrubTokenFromUrl();
    return fromUrl;
  }
  try {
    return window.sessionStorage.getItem(STORAGE_KEY) ?? '';
  } catch {
    // A browser with storage disabled still works for the life of the page.
    return '';
  }
}

function persistToken(token: string): void {
  try {
    window.sessionStorage.setItem(STORAGE_KEY, token);
  } catch {
    // Forgetting the token across a reload is acceptable; failing here is not.
  }
}

/**
 * Rewrite the address bar without `?token=`, keeping the path and the hash
 * route intact. `replaceState`, never `pushState`: the token URL must not
 * become a back-button destination.
 */
function scrubTokenFromUrl(): void {
  try {
    const url = new URL(window.location.href);
    if (!url.searchParams.has('token')) return;
    url.searchParams.delete('token');
    const search = url.searchParams.toString();
    window.history.replaceState(
      null,
      '',
      `${url.pathname}${search.length > 0 ? `?${search}` : ''}${url.hash}`,
    );
  } catch {
    // A browser that refuses replaceState keeps the token in the bar; the
    // dashboard still works, which is the important half.
  }
}

/** True when this tab holds a token — the UI shows the login screen otherwise. */
export function hasSessionToken(): boolean {
  return sessionToken.length > 0;
}

/**
 * Adopt a token typed into the login form (or handed over by a rotation).
 * Nothing is validated here: the caller proves it by calling `/api/me`.
 */
export function setSessionToken(token: string): void {
  sessionToken = token.trim();
  persistToken(sessionToken);
}

/** Forget the token — "Se déconnecter", and the recovery path from a 401. */
export function clearSessionToken(): void {
  sessionToken = '';
  try {
    window.sessionStorage.removeItem(STORAGE_KEY);
  } catch {
    // Nothing to clear.
  }
}

/** Query values; `undefined` entries are dropped rather than serialized as "undefined". */
export type QueryParams = Record<string, string | number | undefined>;

function buildUrl(path: string, params?: QueryParams): string {
  const url = new URL(path, window.location.origin);
  if (params) {
    for (const [key, value] of Object.entries(params)) {
      if (value === undefined) continue;
      url.searchParams.set(key, String(value));
    }
  }
  // Relative form: same origin, and never an absolute URL that could be
  // retargeted. `token` is deliberately absent -- see the module doc above.
  return `${url.pathname}${url.search}`;
}

interface RequestOptions {
  method?: 'GET' | 'POST' | 'PUT';
  params?: QueryParams;
  body?: unknown;
  signal?: AbortSignal;
  /**
   * Non-2xx statuses whose BODY is a legitimate answer rather than an error.
   *
   * The only user is `/healthz`, which answers **503 with a complete, valid
   * payload** when the fleet is down — "down" is what it has to say, not a
   * failure to say anything. Without this the body would be thrown away and
   * the UI would show "erreur HTTP 503" instead of the real fleet state.
   */
  acceptStatus?: readonly number[];
}

/**
 * Combien de fois une lecture rejoue un « base occupée » avant d'abandonner.
 * Trois : le serveur ne tient le verrou que le temps d'un écrivain, et une
 * quatrième tentative signalerait un blocage durable, qui mérite d'être vu.
 */
const BUSY_RETRY_ATTEMPTS = 3;

/**
 * Le délai à respecter avant de rejouer, ou `null` si cette réponse n'est pas
 * un « base occupée ».
 *
 * Le déclencheur est étroit À DESSEIN : un `503` ne suffit pas. `/healthz`
 * répond 503 avec un corps valide (flotte à l'arrêt, ce qu'il DOIT dire), et
 * la page d'accueil répond 503 en HTML quand le bundle n'est pas construit.
 * Seule la réponse du serveur pour une base SQLite occupée porte un
 * `retryAfterMs` numérique — c'est elle, et elle seule, qui est rejouée. Et
 * seulement pour un `GET` : rejouer une écriture, c'est l'appliquer deux fois.
 *
 * Pourquoi ici plutôt que dans React Query : presque toutes les requêtes de ce
 * dashboard posent `retry: false` (un 404 ou un 403 rejoué ne fait que
 * retarder le message juste). « Occupé » n'est pas une erreur — c'est « pas
 * maintenant » — et le client est le seul endroit où cette distinction se fait
 * une fois pour toutes.
 */
function busyRetryDelayMs(method: string, status: number, payload: unknown): number | null {
  if (method !== 'GET' || status !== 503) return null;
  const retryAfterMs = (payload as { retryAfterMs?: unknown } | undefined)?.retryAfterMs;
  if (typeof retryAfterMs !== 'number' || !Number.isFinite(retryAfterMs) || retryAfterMs <= 0) {
    return null;
  }
  return Math.min(retryAfterMs, 5_000);
}

function delay(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    function onAbort(): void {
      clearTimeout(timer);
      reject(new DOMException('aborted', 'AbortError'));
    }
    if (signal?.aborted === true) {
      onAbort();
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * One authenticated JSON request against the dashboard's own origin.
 *
 * Errors are normalized: the server answers `{ error: string }` in French on
 * every 4xx/5xx, so that message is what reaches the toast. A transport
 * failure (server stopped, laptop asleep) becomes a `TypeError` from `fetch`,
 * which we turn into an `ApiError` with status 0 so callers have one shape.
 */
export async function apiFetch<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const { method = 'GET', params, body, signal, acceptStatus } = options;

  const headers: Record<string, string> = { accept: 'application/json' };
  if (sessionToken.length > 0) headers['x-aziz-token'] = sessionToken;
  if (body !== undefined) headers['content-type'] = 'application/json';

  for (let attempt = 0; ; attempt += 1) {
    let response: Response;
    try {
      response = await fetch(buildUrl(path, params), {
        method,
        headers,
        credentials: 'omit',
        cache: 'no-store',
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        ...(signal ? { signal } : {}),
      });
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') throw error;
      throw new ApiError(0, 'dashboard injoignable');
    }

    const text = await response.text();
    const payload: unknown = text.length > 0 ? safeJsonParse(text) : undefined;

    if (!response.ok && acceptStatus?.includes(response.status) !== true) {
      const busyDelayMs = busyRetryDelayMs(method, response.status, payload);
      if (busyDelayMs !== null && attempt < BUSY_RETRY_ATTEMPTS) {
        await delay(busyDelayMs, signal);
        continue;
      }
      throw new ApiError(response.status, errorMessage(payload, response.status));
    }
    return payload as T;
  }
}

/**
 * One authenticated request whose answer is a FILE, not JSON.
 *
 * A plain `<a href>` or `window.open` cannot be used for these: the token
 * travels as the `x-aziz-token` header (see the module doc), and a browser
 * navigation sends no such header — the download would 401. So the bytes are
 * fetched here, with the same auth as every other call, and handed to the
 * browser as a blob by the caller. Errors come back as the same `ApiError`,
 * with the server's French message when it managed to send one.
 */
export async function apiFetchBlob(
  path: string,
  options: { params?: QueryParams } = {},
): Promise<Blob> {
  const headers: Record<string, string> = {};
  if (sessionToken.length > 0) headers['x-aziz-token'] = sessionToken;

  let response: Response;
  try {
    response = await fetch(buildUrl(path, options.params), {
      headers,
      credentials: 'omit',
      cache: 'no-store',
    });
  } catch {
    throw new ApiError(0, 'dashboard injoignable');
  }
  if (!response.ok) {
    const text = await response.text();
    throw new ApiError(response.status, errorMessage(safeJsonParse(text), response.status));
  }
  return response.blob();
}

/**
 * One authenticated Server-Sent-Events stream, consumed with `fetch` and a
 * `ReadableStream` reader rather than with `EventSource`.
 *
 * WHY NOT `EventSource`. It cannot set a request header, and this dashboard's
 * token travels ONLY as `x-aziz-token` (see the module doc): the URL is
 * scrubbed on arrival precisely so no credential sits in the address bar, the
 * history or a screenshot. An `EventSource` would force `?token=` back into
 * the URL of a long-lived connection — the one request most likely to show up
 * in a proxy log. `fetch` keeps the header mechanism and costs us only the SSE
 * framing, which is four lines of parsing. CSP-wise the two are identical:
 * `connect-src 'self'` governs both, and neither needs an `unsafe-*`.
 *
 * Resolves when the server closes the stream; rejects on a transport failure
 * or a non-2xx, so the caller can back off and retry. Aborting `signal` makes
 * it resolve, not reject — a deliberate disconnect is not an error.
 *
 * @param onEvent - Called per SSE event with its `data:` payload and, when the
 *   server sent one, its `id:` (the resume cursor).
 */
export async function apiEventStream(
  path: string,
  options: {
    params?: QueryParams;
    signal: AbortSignal;
    lastEventId?: string | undefined;
    onOpen?: () => void;
    onEvent: (data: string, id: string | undefined) => void;
  },
): Promise<void> {
  const headers: Record<string, string> = { accept: 'text/event-stream' };
  if (sessionToken.length > 0) headers['x-aziz-token'] = sessionToken;
  if (options.lastEventId !== undefined) headers['last-event-id'] = options.lastEventId;

  let response: Response;
  try {
    response = await fetch(buildUrl(path, options.params), {
      headers,
      credentials: 'omit',
      cache: 'no-store',
      signal: options.signal,
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') return;
    throw new ApiError(0, 'dashboard injoignable');
  }

  if (!response.ok) {
    const text = await response.text().catch(() => '');
    throw new ApiError(response.status, errorMessage(safeJsonParse(text), response.status));
  }
  if (response.body === null) throw new ApiError(0, 'flux console indisponible');
  options.onOpen?.();

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      // `stream: true`: an event's JSON can straddle two network chunks, and a
      // multi-byte character can straddle them mid-sequence.
      buffer += decoder.decode(value, { stream: true });
      // Events are separated by a blank line; anything after the last one is
      // a partial event kept for the next chunk.
      let split = buffer.indexOf('\n\n');
      while (split !== -1) {
        const frame = buffer.slice(0, split);
        buffer = buffer.slice(split + 2);
        let data: string | undefined;
        let id: string | undefined;
        for (const line of frame.split('\n')) {
          // A line starting with ':' is a comment — the heartbeat.
          if (line.startsWith('data: ')) data = line.slice(6);
          else if (line.startsWith('id: ')) id = line.slice(4);
        }
        if (data !== undefined) options.onEvent(data, id);
        split = buffer.indexOf('\n\n');
      }
    }
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') return;
    throw new ApiError(0, 'flux console interrompu');
  } finally {
    reader.cancel().catch(() => undefined);
  }
}

function safeJsonParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function errorMessage(payload: unknown, status: number): string {
  if (typeof payload === 'object' && payload !== null && 'error' in payload) {
    const value: unknown = payload.error;
    if (typeof value === 'string' && value.length > 0) return value;
  }
  if (status === 0) return 'dashboard injoignable';
  return `erreur HTTP ${String(status)}`;
}
