/**
 * The application shell: collapsible sidebar, header (breadcrumb, health dot,
 * condensed Claude state, theme toggle) and a global network banner.
 *
 * Every section of the dashboard is served by this React app — the pre-React
 * page and its `/legacy` route were removed once lot 2 reached parity, so
 * there is exactly one dashboard and one set of URLs.
 */
import {
  Banknote,
  BriefcaseBusiness,
  ChevronsLeft,
  ChevronsRight,
  LayoutDashboard,
  LogOut,
  Monitor,
  Moon,
  ServerCog,
  ShieldCheck,
  Sun,
  Users,
  Workflow,
} from 'lucide-react';
import { NavLink, useLocation } from 'react-router-dom';
import { useCallback, useEffect, useState } from 'react';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Separator } from '@/components/ui/separator';
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import {
  useAlerts,
  useApprovals,
  useClaudeStatus,
  useHealth,
  useWorkflowRuns,
} from '@/api/queries';
import { clearSessionToken } from '@/api/client';
import { ROLE_LABELS, useSession } from '@/features/shell/session';
import { useTheme, type ThemePreference } from '@/features/shell/theme';
import { cn } from '@/lib/utils';

const SIDEBAR_STORAGE_KEY = 'aziz.sidebar.collapsed';

interface NavItem {
  to: string;
  label: string;
  icon: typeof LayoutDashboard;
}

const NAV: NavItem[] = [
  { to: '/overview', label: "Vue d'ensemble", icon: LayoutDashboard },
  { to: '/agents', label: 'Agents', icon: Users },
  { to: '/work', label: 'Travail', icon: BriefcaseBusiness },
  { to: '/approvals', label: 'Approbations', icon: ShieldCheck },
  { to: '/workflows', label: 'Workflows', icon: Workflow },
  { to: '/costs', label: 'Coûts', icon: Banknote },
  { to: '/supervision', label: 'Supervision', icon: Monitor },
  { to: '/system', label: 'Système', icon: ServerCog },
];

function readCollapsed(): boolean {
  try {
    return window.localStorage.getItem(SIDEBAR_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

/** Total approvals waiting across the whole fleet — the sidebar badge. */
function usePendingApprovalCount(): number {
  const { data } = useApprovals();
  return (data ?? []).reduce((sum, host) => sum + host.pending.length, 0);
}

/**
 * How many workflow runs are parked waiting on a person — the Workflows
 * badge.
 *
 * A run in `waiting` is one the fleet cannot finish on its own; the badge is
 * there so nobody has to open the page to find that out. A server that
 * predates lot 4 answers 404, the hook stops polling it, and the badge is
 * simply absent — never a zero that could read as "nothing is waiting".
 */
function useWaitingRunCount(): number {
  const { data } = useWorkflowRuns({ name: '', status: 'waiting', since: '', limit: 50 });
  return data?.runs.length ?? 0;
}

/** True when at least one recent alert is `critical` — the sidebar's red dot. */
function useHasCriticalAlert(): boolean {
  const { data } = useAlerts(20);
  return (data?.events ?? []).some((e) => e.severity === 'critical');
}

function HealthDot(): JSX.Element {
  const { data, error, isLoading } = useHealth();
  // A 503 from /healthz is not a transport failure: it IS the "down" answer,
  // so an error here reads as down rather than as unknown.
  const status = isLoading ? 'unknown' : error ? 'down' : (data?.status ?? 'unknown');
  // What makes the fleet degraded, spelled out rather than left to the dot:
  // an operator seeing "dégradé" must know whether to look at a dead host or
  // at the alert feed.
  const reasons: string[] = [];
  const dead = data?.agents.dead ?? 0;
  const criticals = data?.recentCriticalAlerts ?? 0;
  if (dead > 0)
    reasons.push(`${String(dead)} hôte${dead > 1 ? 's' : ''} arrêté${dead > 1 ? 's' : ''}`);
  if (criticals > 0) {
    reasons.push(
      `${String(criticals)} alerte${criticals > 1 ? 's' : ''} critique${criticals > 1 ? 's' : ''}`,
    );
  }
  const label =
    status === 'ok'
      ? 'Flotte en bonne santé'
      : status === 'degraded'
        ? `Flotte dégradée${reasons.length > 0 ? ` · ${reasons.join(', ')}` : ''}`
        : status === 'down'
          ? 'Flotte à l’arrêt'
          : 'Santé inconnue';
  const color =
    status === 'ok'
      ? 'bg-ok'
      : status === 'degraded'
        ? 'bg-warn'
        : status === 'down'
          ? 'bg-destructive'
          : 'bg-muted-foreground';
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span className="flex items-center gap-2" role="status" aria-label={label}>
          <span className={cn('h-2.5 w-2.5 rounded-full', color)} aria-hidden="true" />
          <span className="hidden text-sm text-muted-foreground sm:inline">{label}</span>
        </span>
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  );
}

/** Condensed Claude Code state for the header: model plus 5 h window usage. */
function ClaudeChip(): JSX.Element | null {
  const { data } = useClaudeStatus();
  if (!data?.available) return null;
  const pct = data.fiveHour?.usedPct;
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Badge variant="outline" className="hidden font-normal md:inline-flex">
          {data.model ?? 'Claude'}
          {pct !== undefined ? ` · 5 h ${String(Math.round(pct))} %` : ''}
        </Badge>
      </TooltipTrigger>
      <TooltipContent>
        Claude Code{data.version !== undefined ? ` ${data.version}` : ''}
        {data.activeSessions !== undefined
          ? ` · ${String(data.activeSessions)} session(s) active(s)`
          : ''}
      </TooltipContent>
    </Tooltip>
  );
}

function ThemeToggle(): JSX.Element {
  const { preference, setPreference } = useTheme();
  return (
    <ToggleGroup
      type="single"
      size="sm"
      value={preference}
      onValueChange={(value) => {
        if (value) setPreference(value as ThemePreference);
      }}
      aria-label="Thème"
    >
      <ToggleGroupItem value="light" aria-label="Thème clair">
        <Sun className="h-4 w-4" />
      </ToggleGroupItem>
      <ToggleGroupItem value="dark" aria-label="Thème sombre">
        <Moon className="h-4 w-4" />
      </ToggleGroupItem>
      <ToggleGroupItem value="system" aria-label="Thème système">
        <Monitor className="h-4 w-4" />
      </ToggleGroupItem>
    </ToggleGroup>
  );
}

/**
 * Who is signed in, and the way out.
 *
 * The role is shown next to the name on purpose: with several humans on one
 * dashboard, "why is this button missing for me?" must be answerable from the
 * header, without opening a settings page.
 *
 * Signing out reloads rather than re-rendering: it drops the token, and a full
 * reload is the only way to be certain no in-flight request, cached page or
 * lazily loaded chunk still carries the previous identity's data.
 */
function PrincipalChip(): JSX.Element {
  const me = useSession();
  return (
    <div className="flex items-center gap-2">
      <Tooltip>
        <TooltipTrigger asChild>
          <Badge
            variant="outline"
            className="hidden font-normal sm:inline-flex"
            data-testid="principal-badge"
          >
            {me.name} · {ROLE_LABELS[me.role]}
          </Badge>
        </TooltipTrigger>
        <TooltipContent>
          Connecté en tant que « {me.name} » ({ROLE_LABELS[me.role]}).
        </TooltipContent>
      </Tooltip>
      <Button
        type="button"
        variant="ghost"
        size="icon"
        aria-label="Se déconnecter"
        data-testid="sign-out"
        onClick={() => {
          clearSessionToken();
          window.location.reload();
        }}
      >
        <LogOut className="h-4 w-4" aria-hidden="true" />
      </Button>
    </div>
  );
}

/** Browser offline banner — distinct from "the dashboard server stopped", which surfaces per-query. */
function NetworkBanner(): JSX.Element | null {
  const [online, setOnline] = useState(() => window.navigator.onLine);
  useEffect(() => {
    const up = (): void => {
      setOnline(true);
    };
    const down = (): void => {
      setOnline(false);
    };
    window.addEventListener('online', up);
    window.addEventListener('offline', down);
    return () => {
      window.removeEventListener('online', up);
      window.removeEventListener('offline', down);
    };
  }, []);
  if (online) return null;
  return (
    <div role="alert" className="bg-destructive px-4 py-2 text-sm text-destructive-foreground">
      Hors ligne — les données affichées peuvent être périmées.
    </div>
  );
}

/** Current page title, from the first path segment. */
function useBreadcrumb(): string {
  const { pathname } = useLocation();
  const first = `/${pathname.split('/').filter(Boolean)[0] ?? 'overview'}`;
  return NAV.find((item) => item.to === first)?.label ?? "Vue d'ensemble";
}

export function AppShell({ children }: { children: React.ReactNode }): JSX.Element {
  const [collapsed, setCollapsed] = useState(readCollapsed);
  const pendingApprovals = usePendingApprovalCount();
  const waitingRuns = useWaitingRunCount();
  const hasCritical = useHasCriticalAlert();
  const breadcrumb = useBreadcrumb();

  const toggleCollapsed = useCallback(() => {
    setCollapsed((prev) => {
      const next = !prev;
      try {
        window.localStorage.setItem(SIDEBAR_STORAGE_KEY, next ? '1' : '0');
      } catch {
        // Forgetting the preference is acceptable; breaking the toggle is not.
      }
      return next;
    });
  }, []);

  return (
    <div className="flex min-h-screen bg-background">
      <nav
        aria-label="Navigation principale"
        className={cn(
          'sticky top-0 hidden h-screen shrink-0 flex-col border-r bg-card transition-[width] duration-200 sm:flex',
          collapsed ? 'w-14' : 'w-60',
        )}
      >
        <div className="flex h-14 items-center gap-2 px-3">
          <span className={cn('font-semibold tracking-tight', collapsed && 'sr-only')}>AZIZ</span>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="ml-auto"
            aria-label={collapsed ? 'Déplier la navigation' : 'Replier la navigation'}
            aria-expanded={!collapsed}
            onClick={toggleCollapsed}
          >
            {collapsed ? (
              <ChevronsRight className="h-4 w-4" />
            ) : (
              <ChevronsLeft className="h-4 w-4" />
            )}
          </Button>
        </div>
        <Separator />
        <ScrollArea className="flex-1">
          <ul className="space-y-1 p-2">
            {NAV.map((item) => {
              const Icon = item.icon;
              const badgeCount =
                item.to === '/approvals' && pendingApprovals > 0
                  ? pendingApprovals
                  : item.to === '/workflows' && waitingRuns > 0
                    ? waitingRuns
                    : 0;
              const badgeLabel =
                item.to === '/workflows'
                  ? `${String(waitingRuns)} run(s) en attente d’un humain`
                  : `${String(pendingApprovals)} approbation(s) en attente`;
              const showCritical = item.to === '/supervision' && hasCritical;
              return (
                <li key={item.to}>
                  <NavLink
                    to={item.to}
                    className={({ isActive }) =>
                      cn(
                        'flex items-center gap-3 rounded-md px-3 py-2 text-sm transition-colors',
                        'hover:bg-accent hover:text-accent-foreground',
                        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                        isActive && 'bg-accent font-medium text-accent-foreground',
                      )
                    }
                    title={collapsed ? item.label : undefined}
                  >
                    <Icon className="h-4 w-4 shrink-0" aria-hidden="true" />
                    <span className={cn('flex-1 truncate', collapsed && 'sr-only')}>
                      {item.label}
                    </span>
                    {badgeCount > 0 ? (
                      <Badge variant="warn" className="shrink-0" title={badgeLabel}>
                        {badgeCount}
                      </Badge>
                    ) : null}
                    {showCritical ? (
                      <span
                        className="h-2 w-2 shrink-0 rounded-full bg-destructive"
                        role="status"
                        aria-label="Alerte critique"
                      />
                    ) : null}
                  </NavLink>
                </li>
              );
            })}
          </ul>
        </ScrollArea>
      </nav>

      <div className="flex min-w-0 flex-1 flex-col">
        <NetworkBanner />
        <header className="sticky top-0 z-10 flex h-14 items-center gap-3 border-b bg-background/95 px-4 backdrop-blur">
          <h1 className="truncate text-base font-semibold">{breadcrumb}</h1>
          <div className="ml-auto flex items-center gap-3">
            <ClaudeChip />
            <HealthDot />
            <ThemeToggle />
            <PrincipalChip />
          </div>
        </header>
        <main className="min-w-0 flex-1 p-4">{children}</main>
      </div>
    </div>
  );
}
