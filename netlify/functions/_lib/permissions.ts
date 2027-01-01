// Who may do what in a family. The single source for handler checks; the
// plpgsql functions in db/migrations/0002_family_access.sql mirror the
// member-on-member rules (family_role_manages, family_can_grant) and re-check
// them under the household lock. tests/familyAccessFunctions.test.ts compares
// the two tables.
import type { MemberRole, MonitorDeviceRole } from '../../../types/monitor'

export type { MemberRole }
export const MEMBER_ROLES: readonly MemberRole[] = ['owner', 'admin', 'caregiver', 'sitter']

export type DeviceKind = 'nursery' | 'member'

/** The nursery device acts for the room it sits in; a member device acts for its person. */
export type Actor =
  | { kind: 'nursery' }
  | { kind: 'member'; memberId: string; role: MemberRole }

/** Actions with no target. */
export type FamilyAction =
  | 'media.watch'
  | 'media.publish'
  // Being heard in the room from a phone, while watching it.
  | 'media.talk'
  // Changing a room's light from a phone.
  | 'room.control'
  // The in-person QR code the nursery shows today (role decided at approval).
  | 'invite.pairing_code'
  // Adding another phone for yourself.
  | 'invite.own_device'
  | 'request.decide'
  | 'family.view_devices'
  | 'family.view_members'
  | 'nursery.manage'
  | 'family.transfer_ownership'
  | 'family.delete'
  | 'family.leave'

/** Actions on another member, or on a role being granted. */
export type MemberAction = 'member.invite' | 'member.remove' | 'member.change_role' | 'device.revoke'

export interface MemberTarget {
  /** Absent for member.invite, where the target is the role being granted. */
  memberId?: string
  role: MemberRole
  /** member.change_role only. */
  nextRole?: MemberRole
}

/**
 * Owner manages everyone else; admins manage caregivers and sitters only;
 * caregivers and sitters manage nobody. Mirrors family_role_manages().
 */
export const roleManages = (actor: MemberRole, target: MemberRole): boolean => {
  if (actor === 'owner') return target !== 'owner'
  if (actor === 'admin') return target === 'caregiver' || target === 'sitter'
  return false
}

/** Roles a member may invite. Never owner. Mirrors family_can_grant(). */
export const canGrant = (actor: MemberRole, granted: MemberRole): boolean =>
  granted !== 'owner' && roleManages(actor, granted)

const MEMBER_RULES: Record<FamilyAction, (role: MemberRole) => boolean> = {
  'media.watch': () => true,
  'media.publish': () => false,
  // Whoever may watch, babysitters too, until their access ends.
  'media.talk': role => MEMBER_RULES['media.watch'](role),
  // A babysitter is let in to watch and listen, for a while.
  'room.control': role => role !== 'sitter',
  'invite.pairing_code': role => role === 'owner' || role === 'admin',
  'invite.own_device': role => role !== 'sitter',
  'request.decide': role => role === 'owner' || role === 'admin',
  'family.view_devices': role => role === 'owner' || role === 'admin',
  // Names only for caregivers.
  'family.view_members': role => role !== 'sitter',
  'nursery.manage': role => role === 'owner' || role === 'admin',
  'family.transfer_ownership': role => role === 'owner',
  'family.delete': role => role === 'owner',
  // The owner transfers ownership first.
  'family.leave': role => role !== 'owner'
}

// The nursery device keeps today's powers: it shows the pairing code, approves
// requests and sees the device list, because physical access to the room is
// the original trust root.
const NURSERY_ACTIONS = new Set<FamilyAction | MemberAction>([
  'media.publish',
  'invite.pairing_code',
  'request.decide',
  'family.view_devices',
  'device.revoke'
])

export function can(actor: Actor, action: FamilyAction): boolean
export function can(actor: Actor, action: MemberAction, target: MemberTarget): boolean
export function can(actor: Actor, action: FamilyAction | MemberAction, target?: MemberTarget): boolean {
  if (actor.kind === 'nursery') return NURSERY_ACTIONS.has(action)
  if (action in MEMBER_RULES) return MEMBER_RULES[action as FamilyAction](actor.role)
  if (!target) return false
  const self = target.memberId !== undefined && target.memberId === actor.memberId
  switch (action as MemberAction) {
    case 'member.invite':
      return canGrant(actor.role, target.role)
    case 'member.remove':
      return !self && roleManages(actor.role, target.role)
    case 'member.change_role':
      return !self
        && target.nextRole !== undefined
        && target.nextRole !== 'owner'
        && roleManages(actor.role, target.role)
        && roleManages(actor.role, target.nextRole)
    case 'device.revoke':
      return self || roleManages(actor.role, target.role)
  }
  return false
}

/**
 * The role older clients understand. Owner and admin map to 'owner' so old
 * bundles still show management controls; the server stays the authority.
 * Mirrors legacy_member_role().
 */
export const legacyRole = (kind: DeviceKind, role: MemberRole | null): MonitorDeviceRole => {
  if (kind === 'nursery') return 'monitor'
  return role === 'owner' || role === 'admin' ? 'owner' : 'viewer'
}
