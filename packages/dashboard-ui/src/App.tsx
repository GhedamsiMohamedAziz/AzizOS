/**
 * Providers + routes.
 *
 * HASH ROUTER, deliberately: the dashboard is opened from a URL carrying
 * `?token=` in the query string, and only the server's `GET /` serves the
 * bundle. A history router would make `/agents/leo` a real request the server
 * would answer 404 to on reload; a hash router keeps every navigation inside
 * `/#/...`, so the page always reloads through `GET /?token=...` and the token
 * survives. It also means no server-side SPA fallback is needed at all.
 *
 * CODE-SPLIT PER ROUTE. Every page is a `React.lazy` chunk, so the first paint
 * downloads the shell plus one page instead of the whole dashboard — and the
 * bundle stays under Vite's chunk-size warning threshold. The dynamic imports
 * are resolved by the module loader from the entry chunk the server already
 * stamped with the CSP nonce, so each lazily loaded chunk inherits it (Vite's
 * `html.cspNonce` covers the `<link rel="modulepreload">` tags, and the loader
 * copies the nonce onto the scripts it injects); the Playwright suite asserts
 * that no CSP violation appears after visiting every route.
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { HashRouter, Navigate, Route, Routes } from 'react-router-dom';
import { lazy, Suspense, useCallback, useEffect, useState } from 'react';

import { Toaster } from '@/components/ui/sonner';
import { TooltipProvider } from '@/components/ui/tooltip';
import { LoadingRows } from '@/components/states';
import { ApiError, clearSessionToken, hasSessionToken, setSessionToken } from '@/api/client';
import { useMe } from '@/api/queries';
import { AppShell } from '@/features/shell/app-shell';
import { SessionProvider } from '@/features/shell/session';
import { ThemeProvider, useTheme } from '@/features/shell/theme';
import { LoginPage } from '@/pages/login-page';
import type { MeApiResponse } from '@/api/types';

const OverviewPage = lazy(() =>
  import('@/pages/overview-page').then((m) => ({ default: m.OverviewPage })),
);
const AgentsPage = lazy(() =>
  import('@/pages/agents-page').then((m) => ({ default: m.AgentsPage })),
);
const WorkPage = lazy(() => import('@/pages/work-page').then((m) => ({ default: m.WorkPage })));
const ApprovalsPage = lazy(() =>
  import('@/pages/approvals-page').then((m) => ({ default: m.ApprovalsPage })),
);
const CostsPage = lazy(() => import('@/pages/costs-page').then((m) => ({ default: m.CostsPage })));
const SupervisionPage = lazy(() =>
  import('@/pages/supervision-page').then((m) => ({ default: m.SupervisionPage })),
);
const SystemPage = lazy(() =>
  import('@/pages/system-page').then((m) => ({ default: m.SystemPage })),
);
const WorkflowsPage = lazy(() =>
  import('@/pages/workflows-page').then((m) => ({ default: m.WorkflowsPage })),
);

/** See `legacyServer` below: what a dashboard server without `/api/me` implies. */
const LEGACY_PRINCIPAL: MeApiResponse = {
  id: 'root',
  name: 'root',
  role: 'admin',
  permissions: {
    mutate: true,
    manageUsers: true,
    rotateRootToken: true,
    archiveAgents: true,
    editDenyRules: true,
    consolidateMemory: true,
  },
};

function makeQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        // Every read is a cheap local file/socket read on 127.0.0.1, and the
        // operator is watching a live fleet: refetching on focus is what they
        // expect, and one retry is enough for a host that is mid-restart.
        retry: 1,
        refetchOnWindowFocus: true,
        staleTime: 5_000,
      },
    },
  });
}

/** Sonner needs the resolved theme; it lives below <ThemeProvider>. */
function ThemedToaster(): JSX.Element {
  const { resolved } = useTheme();
  return <Toaster theme={resolved} richColors closeButton position="bottom-right" />;
}

/**
 * Shown while a route chunk downloads. It is the same `aria-busy` skeleton
 * every panel uses, so the e2e suite's one "nothing is busy" wait covers
 * chunk loading too.
 */
function RouteFallback(): JSX.Element {
  return <LoadingRows rows={6} />;
}

/**
 * The authentication gate: `/api/me` is the ONE question that decides whether
 * the dashboard renders at all.
 *
 * A 401 (no token, wrong token, disabled account) or a 403 sends the operator
 * back to the login form carrying the server's own message; anything else is a
 * transport problem and is reported as such, because telling somebody their
 * credential is bad when the server is simply down sends them hunting for a
 * new token they do not need.
 */
function AuthenticatedApp({
  onSignedOut,
}: {
  onSignedOut: (message?: string) => void;
}): JSX.Element {
  const me = useMe();

  const error = me.error;
  const rejected = error instanceof ApiError && (error.status === 401 || error.status === 403);
  // A **404** means this bundle is newer than the server process serving it:
  // `/api/me` did not exist before per-user tokens. That happens every time an
  // operator rebuilds the UI without restarting the dashboard service, so it
  // is a normal upgrade state, not a failure. Fall back to the identity such a
  // server actually implements: one shared token, every holder an admin. No
  // privilege is invented — that server has no roles to enforce, and it still
  // checks its own token on every request.
  const legacyServer = error instanceof ApiError && error.status === 404;

  // In an effect, not during render: signing out sets state in the parent, and
  // React must be allowed to finish this render first.
  useEffect(() => {
    if (rejected) onSignedOut(error.message);
  }, [rejected, error, onSignedOut]);

  if (me.isLoading || rejected) return <LoadingRows rows={6} />;

  if (error !== null && !legacyServer) {
    return (
      <div className="p-6 text-sm text-destructive" role="alert">
        Dashboard injoignable : {error instanceof Error ? error.message : 'erreur inconnue'}
      </div>
    );
  }

  const principal: MeApiResponse | undefined = legacyServer ? LEGACY_PRINCIPAL : me.data;
  if (principal === undefined) return <LoadingRows rows={6} />;

  return (
    <SessionProvider me={principal}>
      <HashRouter>
        <AppShell>
          <Suspense fallback={<RouteFallback />}>
            <Routes>
              <Route path="/" element={<Navigate to="/overview" replace />} />
              <Route path="/overview" element={<OverviewPage />} />
              <Route path="/agents" element={<AgentsPage />} />
              <Route path="/agents/:name" element={<AgentsPage />} />
              <Route path="/agents/:name/:tab" element={<AgentsPage />} />
              <Route path="/work" element={<WorkPage />} />
              {/* Lot « Tâches ++ » §3 : la timeline est une ROUTE, pas un
                  onglet local, pour qu'un lien vers elle y atterrisse. */}
              <Route path="/work/timeline" element={<WorkPage />} />
              <Route path="/approvals" element={<ApprovalsPage />} />
              {/* `runs/:id` is declared BEFORE `:name`, so a run id can never
                  be read as a workflow name. */}
              <Route path="/workflows" element={<WorkflowsPage />} />
              <Route path="/workflows/runs/:id" element={<WorkflowsPage />} />
              <Route path="/workflows/:name" element={<WorkflowsPage />} />
              <Route path="/workflows/:name/:tab" element={<WorkflowsPage />} />
              <Route path="/costs" element={<CostsPage />} />
              <Route path="/supervision" element={<SupervisionPage />} />
              <Route path="/system" element={<SystemPage />} />
              <Route path="*" element={<Navigate to="/overview" replace />} />
            </Routes>
          </Suspense>
        </AppShell>
      </HashRouter>
    </SessionProvider>
  );
}

export function App(): JSX.Element {
  const [queryClient] = useState(makeQueryClient);
  // Bumped on every sign-in/sign-out so the gate below re-evaluates
  // `hasSessionToken()` — the token lives outside React, in `client.ts`.
  const [authGeneration, setAuthGeneration] = useState(0);
  const [loginError, setLoginError] = useState<string | undefined>(undefined);

  const signIn = useCallback(
    (token: string) => {
      setSessionToken(token);
      setLoginError(undefined);
      // Nothing cached under the previous identity may survive a sign-in:
      // roles differ, and a stale panel would show a colleague's view.
      queryClient.clear();
      setAuthGeneration((n) => n + 1);
    },
    [queryClient],
  );

  const signOut = useCallback(
    (message?: string) => {
      clearSessionToken();
      setLoginError(message);
      queryClient.clear();
      setAuthGeneration((n) => n + 1);
    },
    [queryClient],
  );

  if (!hasSessionToken()) {
    return (
      <ThemeProvider>
        <LoginPage onSubmit={signIn} errorMessage={loginError} />
        <ThemedToaster />
      </ThemeProvider>
    );
  }

  return (
    <ThemeProvider>
      <QueryClientProvider client={queryClient}>
        <TooltipProvider delayDuration={200}>
          <AuthenticatedApp key={authGeneration} onSignedOut={signOut} />
          <ThemedToaster />
        </TooltipProvider>
      </QueryClientProvider>
    </ThemeProvider>
  );
}
