/**
 * The current principal, available to every component below the shell.
 *
 * THE SERVER IS THE SOURCE OF TRUTH. What lives here is only what the UI needs
 * to avoid offering an action it knows will be refused: hiding a button is a
 * courtesy, not a control. `dashboard-server.ts`'s `requiredRole` decides, and
 * it decides again for every request, whatever this context says.
 */
import { createContext, useContext } from 'react';

import type { DashboardPermissions, MeApiResponse } from '@/api/types';

const SessionContext = createContext<MeApiResponse | null>(null);

export function SessionProvider({
  me,
  children,
}: {
  me: MeApiResponse;
  children: React.ReactNode;
}): JSX.Element {
  return <SessionContext.Provider value={me}>{children}</SessionContext.Provider>;
}

/**
 * The signed-in principal. Throws outside the provider, deliberately: a
 * component that asks who the user is must never silently render as if nobody
 * were signed in.
 */
export function useSession(): MeApiResponse {
  const value = useContext(SessionContext);
  if (value === null) throw new Error('useSession hors de <SessionProvider>');
  return value;
}

/** What the server will let the current principal do. */
export function usePermissions(): DashboardPermissions {
  return useSession().permissions;
}

/** True when the principal may perform ANY mutation (`operator` and above). */
export function useCanMutate(): boolean {
  return usePermissions().mutate;
}

/**
 * Renders `children` only when the principal may mutate.
 *
 * A COMPONENT rather than a hook, so it can wrap one button in the middle of a
 * deeply nested tree without every enclosing component having to grow a
 * `canMutate` local. It renders a fragment, so it adds no DOM node and cannot
 * disturb a flex or grid layout.
 *
 * Hiding, not disabling: for a `viewer` EVERY write is refused, so a screenful
 * of greyed-out buttons would only be a screenful of things they cannot do.
 * Disabling with a tooltip is reserved for the narrower case — an `operator`
 * in front of an admin-only action — where the control is worth explaining.
 */
export function Mutating({ children }: { children: React.ReactNode }): JSX.Element | null {
  return useCanMutate() ? <>{children}</> : null;
}

/** French label for a role, for the header badge and the users table. */
export const ROLE_LABELS: Record<MeApiResponse['role'], string> = {
  viewer: 'Lecture seule',
  operator: 'Opérateur',
  admin: 'Administrateur',
};

/**
 * Why a control is unavailable, in one sentence — used as a tooltip on a
 * disabled button so "greyed out" never has to be guessed at.
 */
export const NO_MUTATION_REASON = 'Votre rôle est en lecture seule.';
export const ADMIN_ONLY_REASON = 'Action réservée aux administrateurs.';
