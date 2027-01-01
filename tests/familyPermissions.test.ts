import { describe, expect, it } from 'vitest'
import { can, canGrant, legacyRole, MEMBER_ROLES, roleManages, type Actor, type MemberRole } from '../netlify/functions/_lib/permissions'

const member = (role: MemberRole, memberId = 'me'): Actor => ({ kind: 'member', memberId, role })
const nursery: Actor = { kind: 'nursery' }

describe('family permissions', () => {
  it('lets the owner manage everyone else, admins only caregivers and sitters, and nobody else anyone', () => {
    const table = Object.fromEntries(MEMBER_ROLES.map(actor => [actor, MEMBER_ROLES.filter(target => roleManages(actor, target))]))
    expect(table).toEqual({
      owner: ['admin', 'caregiver', 'sitter'],
      admin: ['caregiver', 'sitter'],
      caregiver: [],
      sitter: []
    })
  })

  it('only lets the owner invite admins, admins invite caregivers and sitters, and nobody invite an owner', () => {
    const table = Object.fromEntries(MEMBER_ROLES.map(actor => [actor, MEMBER_ROLES.filter(granted => canGrant(actor, granted))]))
    expect(table).toEqual({ owner: ['admin', 'caregiver', 'sitter'], admin: ['caregiver', 'sitter'], caregiver: [], sitter: [] })
    for (const role of MEMBER_ROLES) {
      expect(can(member('caregiver'), 'member.invite', { role })).toBe(false)
      expect(can(nursery, 'member.invite', { role })).toBe(false)
    }
  })

  it('does not let caregivers or sitters show the pairing code or approve requests', () => {
    for (const role of ['caregiver', 'sitter'] as const) {
      expect(can(member(role), 'invite.pairing_code')).toBe(false)
      expect(can(member(role), 'request.decide')).toBe(false)
      expect(can(member(role), 'family.view_devices')).toBe(false)
    }
    for (const actor of [nursery, member('owner'), member('admin')]) {
      expect(can(actor, 'invite.pairing_code')).toBe(true)
      expect(can(actor, 'request.decide')).toBe(true)
    }
  })

  it('lets everyone but sitters change a room from their phone, and never a nursery device', () => {
    expect(MEMBER_ROLES.filter(role => can(member(role), 'room.control'))).toEqual(['owner', 'admin', 'caregiver'])
    expect(can(nursery, 'room.control')).toBe(false)
  })

  it('lets everyone but sitters add their own phone', () => {
    expect(MEMBER_ROLES.filter(role => can(member(role), 'invite.own_device'))).toEqual(['owner', 'admin', 'caregiver'])
  })

  it('only lets the owner promote to, demote or change an admin', () => {
    const change = (actor: MemberRole, from: MemberRole, to: MemberRole) =>
      can(member(actor), 'member.change_role', { memberId: 'them', role: from, nextRole: to })
    expect(change('owner', 'caregiver', 'admin')).toBe(true)
    expect(change('owner', 'admin', 'caregiver')).toBe(true)
    expect(change('admin', 'caregiver', 'admin')).toBe(false)
    expect(change('admin', 'admin', 'caregiver')).toBe(false)
    expect(change('admin', 'caregiver', 'sitter')).toBe(true)
    expect(change('admin', 'sitter', 'caregiver')).toBe(true)
    expect(change('caregiver', 'sitter', 'caregiver')).toBe(false)
    // Nobody becomes owner this way, and nobody changes their own role.
    expect(change('owner', 'admin', 'owner')).toBe(false)
    expect(can(member('owner'), 'member.change_role', { memberId: 'me', role: 'owner', nextRole: 'admin' })).toBe(false)
  })

  it('only lets the owner remove admins, and never lets anyone remove the owner or themself', () => {
    const remove = (actor: MemberRole, target: MemberRole, memberId = 'them') => can(member(actor), 'member.remove', { memberId, role: target })
    expect(remove('owner', 'admin')).toBe(true)
    expect(remove('admin', 'admin')).toBe(false)
    expect(remove('admin', 'caregiver')).toBe(true)
    expect(remove('admin', 'owner')).toBe(false)
    expect(remove('caregiver', 'sitter')).toBe(false)
    expect(remove('admin', 'admin', 'me')).toBe(false)
    expect(can(nursery, 'member.remove', { memberId: 'them', role: 'sitter' })).toBe(false)
  })

  it('lets anyone revoke their own devices, managers revoke the devices of people they manage, and the nursery any', () => {
    expect(can(member('sitter'), 'device.revoke', { memberId: 'me', role: 'sitter' })).toBe(true)
    expect(can(member('caregiver'), 'device.revoke', { memberId: 'them', role: 'sitter' })).toBe(false)
    expect(can(member('admin'), 'device.revoke', { memberId: 'them', role: 'owner' })).toBe(false)
    expect(can(member('admin'), 'device.revoke', { memberId: 'them', role: 'admin' })).toBe(false)
    expect(can(member('owner'), 'device.revoke', { memberId: 'them', role: 'admin' })).toBe(true)
    expect(can(nursery, 'device.revoke', { memberId: 'them', role: 'owner' })).toBe(true)
  })

  it('keeps ownership and leaving to the right people', () => {
    expect(MEMBER_ROLES.filter(role => can(member(role), 'family.transfer_ownership'))).toEqual(['owner'])
    expect(MEMBER_ROLES.filter(role => can(member(role), 'family.delete'))).toEqual(['owner'])
    expect(MEMBER_ROLES.filter(role => can(member(role), 'family.leave'))).toEqual(['admin', 'caregiver', 'sitter'])
    expect(can(nursery, 'family.leave')).toBe(false)
  })

  it('lets members watch and only the nursery publish', () => {
    expect(MEMBER_ROLES.every(role => can(member(role), 'media.watch'))).toBe(true)
    expect(MEMBER_ROLES.some(role => can(member(role), 'media.publish'))).toBe(false)
    expect(can(nursery, 'media.publish')).toBe(true)
    expect(can(nursery, 'media.watch')).toBe(false)
  })

  it('lets everyone who may watch talk to the room, babysitters included, and no nursery', () => {
    expect(MEMBER_ROLES.filter(role => can(member(role), 'media.talk'))).toEqual(MEMBER_ROLES.filter(role => can(member(role), 'media.watch')))
    expect(can(nursery, 'media.talk')).toBe(false)
  })

  it('maps roles to what older clients understand', () => {
    expect(legacyRole('nursery', null)).toBe('monitor')
    expect(MEMBER_ROLES.map(role => legacyRole('member', role))).toEqual(['owner', 'owner', 'viewer', 'viewer'])
  })
})
