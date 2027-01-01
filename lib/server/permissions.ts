import {
  FREE_SEAT_ROLES,
  INVITABLE_ROLES,
  MAX_FREE_OBSERVER_SEATS,
  ORG_ROLES,
  PAID_SEAT_ROLES,
  ROLE_LABELS,
  ROLE_PERMISSIONS,
  hasPermission,
  isFreeSeatRole,
  isInvitableRole,
  isOrgRole,
  isReadOnlyRole,
  type FreeSeatRole,
  type InvitableRole,
  type OrgRole,
  type PaidSeatRole,
  type PermissionAction,
} from '../roles';
import { ApiError } from './http';
import type { OrgContext } from './session';

export {
  FREE_SEAT_ROLES,
  INVITABLE_ROLES,
  MAX_FREE_OBSERVER_SEATS,
  ORG_ROLES,
  PAID_SEAT_ROLES,
  ROLE_LABELS,
  ROLE_PERMISSIONS,
  hasPermission,
  isFreeSeatRole,
  isInvitableRole,
  isOrgRole,
  isReadOnlyRole,
  type FreeSeatRole,
  type InvitableRole,
  type OrgRole,
  type PaidSeatRole,
  type PermissionAction,
};

/**
 * Throws 403 ApiError when the caller's workspace seat is suspended or role does not grant `action`.
 */
export function assertPermission(ctx: OrgContext, action: PermissionAction): void {
  if (ctx.seatSuspended) {
    throw new ApiError(
      403,
      'plan_required',
      'Your workspace seat is currently inactive because the workspace plan or seat count changed.'
    );
  }
  if (!hasPermission(ctx.role, action)) {
    throw new ApiError(
      403,
      'forbidden',
      'Your workspace role does not allow this action.'
    );
  }
}
