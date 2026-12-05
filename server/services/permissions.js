/**
 * Pure authorization rules for family servers and location visibility.
 *
 * Rules implemented here (and enforced by the API on every request):
 *  1. Only approved members can see any live location data.
 *  2. Host sees every approved member (unless that member switched sharing off).
 *  3. Approved members can see each other only while the family's member-visibility
 *     toggle is on, the viewer's `can_view_members` is on and the target is sharing.
 *  4. The host's own location is hidden from normal members unless the host enables
 *     "share host location" *and* grants that specific member `can_view_host`.
 *  5. Pending / revoked members see nothing at all.
 */

export const ROLE = { HOST: 'host', MEMBER: 'member' };
export const STATUS = { PENDING: 'pending', APPROVED: 'approved', REVOKED: 'revoked' };

export function defaultMemberPermissions(isHost = false) {
  return {
    canViewMembers: true,
    canShareLocation: true,
    canViewHost: false,
    ...(isHost ? { canViewHost: true } : {}),
  };
}

export function isApproved(member) {
  return member?.status === STATUS.APPROVED;
}

export function isHost(member) {
  return member?.role === ROLE.HOST;
}

/**
 * @returns {{visible: boolean, reason: string|null}}
 */
export function locationVisibility({ viewer, target, settings }) {
  if (!viewer || !target) return { visible: false, reason: 'not_found' };
  if (!isApproved(viewer)) return { visible: false, reason: 'not_approved' };
  if (viewer.id === target.id) return { visible: true, reason: null };
  if (!isApproved(target)) return { visible: false, reason: 'target_not_approved' };
  if (!target.permissions?.canShareLocation) return { visible: false, reason: 'sharing_off' };

  if (isHost(target)) {
    const granted = settings?.hostVisible !== false && viewer.permissions?.canViewHost === true;
    return granted ? { visible: true, reason: null } : { visible: false, reason: 'host_private' };
  }
  if (isHost(viewer)) return { visible: true, reason: null };
  if (!settings?.memberVisibility) return { visible: false, reason: 'family_hidden' };
  if (!viewer.permissions?.canViewMembers) return { visible: false, reason: 'no_permission' };
  return { visible: true, reason: null };
}

/** Member ids whose locations `viewer` may receive. */
export function visibleMemberIds(viewer, context) {
  const ids = new Set();
  for (const target of context.members) {
    const { visible } = locationVisibility({ viewer, target, settings: context.settings });
    if (visible) ids.add(target.id);
  }
  return [...ids];
}

/** Can `actor` manage this family server (approve / revoke / remove / permissions)? */
export function canManage(actor) {
  return actor?.role === ROLE.HOST && isApproved(actor);
}

/** Members are visible in the roster to approved members with can_view_members (or host). */
export function canViewRoster(viewer) {
  if (!isApproved(viewer)) return false;
  return isHost(viewer) || viewer.permissions?.canViewMembers !== false;
}
