/**
 * Dashboard users: list, create, rotate, disable, role, last-seen.
 *
 * One domain of the real `AdminActions` (ADR-0019, plan M4): the method
 * bodies are those of the former single `admin-actions.ts`, unchanged, and
 * `buildAdminActions` (`./index.ts`) composes every domain into the object
 * the dashboard is given.
 */

import {
  createDashboardUser,
  listDashboardUsers,
  rotateDashboardUserToken,
  setDashboardUserDisabled,
  setDashboardUserRole,
  touchDashboardUser,
} from '@aziz/core';
import type {
  AdminActions,
  AdminCreateUserParams,
  AdminDashboardUser,
  AdminUserMutationResult,
  AdminUserRole,
} from '@aziz/web';

export function usersActions(
  azizHome: string,
): Pick<
  AdminActions,
  | 'listDashboardUsers'
  | 'createDashboardUser'
  | 'rotateDashboardUserToken'
  | 'setDashboardUserDisabled'
  | 'setDashboardUserRole'
  | 'touchDashboardUser'
> {
  return {
    listDashboardUsers(): Promise<AdminDashboardUser[]> {
      return listDashboardUsers(azizHome);
    },

    createDashboardUser(params: AdminCreateUserParams): Promise<AdminUserMutationResult> {
      return createDashboardUser(azizHome, {
        name: params.name,
        email: params.email,
        role: params.role,
        createdBy: params.createdBy,
      });
    },

    rotateDashboardUserToken(id: string): Promise<AdminUserMutationResult> {
      return rotateDashboardUserToken(azizHome, id);
    },

    setDashboardUserDisabled(id: string, disabled: boolean): Promise<AdminUserMutationResult> {
      return setDashboardUserDisabled(azizHome, id, disabled);
    },

    setDashboardUserRole(id: string, role: AdminUserRole): Promise<AdminUserMutationResult> {
      return setDashboardUserRole(azizHome, id, role);
    },

    touchDashboardUser(id: string): Promise<void> {
      return touchDashboardUser(azizHome, id);
    },

    // -------------------------------------------------------------------------
    // Workflows (lot 2). Each of these opens `workflows.sqlite` (and
    // `company.sqlite`) for the duration of ONE request and closes it, exactly
    // like the `aziz workflow` sibling commands: the dashboard process must
    // never hold a second long-lived writer against a database the supervisor
    // is ticking on.
    //
    // None of them journals to `workflow-audit.ndjson`: that file has a single
    // writer, the supervisor. What the dashboard did is in `admin-audit.ndjson`
    // with its actor, which is the record an operator actually needs.
    // -------------------------------------------------------------------------
  };
}
