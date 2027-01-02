// The family functions from db/migrations/0002_family_access.sql, called
// directly (handlers arrive in later phases). Runs only when
// MONITOR_TEST_DATABASE_URL points at a disposable database.
import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { migrate } from '../scripts/lib/migrations.mjs'
import { canGrant, MEMBER_ROLES, roleManages, type MemberRole } from '../netlify/functions/_lib/permissions'

const url = process.env.MONITOR_TEST_DATABASE_URL
// Postgres on a busy CI machine: a test can take longer than the usual 5 seconds.
vi.setConfig({ testTimeout: 20_000 })
const schema = `family_functions_${randomUUID().replace(/-/g, '')}`
let pool: pg.Pool

const one = async <T = Record<string, any>>(sql: string, params: unknown[] = []): Promise<T> => (await pool.query(sql, params)).rows[0] as T
const call = async <T = Record<string, any>>(fn: string, ...args: unknown[]): Promise<T> => {
  const placeholders = args.map((_, index) => `$${index + 1}`).join(', ')
  return (await one<{ result: T }>(`select ${fn}(${placeholders}) as result`, args)).result
}
const hash = () => randomUUID() + randomUUID()

interface Family { householdId: string; monitorId: string; nurseryDeviceId: string }
interface Person { memberId: string; deviceId: string }

const newFamily = async (): Promise<Family> => {
  const household = await one('insert into households default values returning id')
  const monitor = await one(`insert into monitors (household_id, room_name) values ($1, new_monitor_room_name()) returning id`, [household.id])
  const device = await one(`insert into devices (household_id, monitor_id, display_name, kind, credential_hash)
                            values ($1, $2, 'Nursery device', 'nursery', $3) returning id`, [household.id, monitor.id, hash()])
  return { householdId: household.id, monitorId: monitor.id, nurseryDeviceId: device.id }
}

const addNursery = async (family: Family): Promise<string> =>
  (await one(`insert into monitors (household_id, room_name, sort_order) values ($1, new_monitor_room_name(), 1) returning id`, [family.householdId])).id

const addDevice = async (family: Family, memberId: string): Promise<string> =>
  (await one(`insert into devices (household_id, monitor_id, member_id, display_name, kind, credential_hash)
              values ($1, $2, $3, 'Phone', 'member', $4) returning id`, [family.householdId, family.monitorId, memberId, hash()])).id

const addMember = async (family: Family, role: MemberRole, expiresAt: string | null = null): Promise<Person> => {
  const member = await one(`insert into members (household_id, display_name, access_role, access_expires_at)
                            values ($1, $2, $3, $4) returning id`, [family.householdId, `${role} person`, role, expiresAt])
  return { memberId: member.id, deviceId: await addDevice(family, member.id) }
}

const newInvite = async (family: Family, options: {
  purpose?: 'nursery_pairing' | 'member' | 'device'
  byDeviceId?: string
  byMemberId?: string | null
  grantRole?: MemberRole
  grantNurseryIds?: string[]
  grantExpiresAt?: string
  targetMemberId?: string
} = {}): Promise<string> => (await one(
  `insert into pairing_invites (household_id, monitor_id, created_by_device_id, created_by_member_id, invite_hash, expires_at,
                                purpose, grant_role, grant_nursery_ids, grant_access_expires_at, target_member_id)
   values ($1, $2, $3, $4, $5, now() + interval '1 day', $6, $7, $8, $9, $10) returning id`,
  [family.householdId, options.purpose === 'member' || options.purpose === 'device' ? null : family.monitorId,
    options.byDeviceId ?? family.nurseryDeviceId, options.byMemberId ?? null, hash(), options.purpose ?? 'nursery_pairing',
    options.grantRole ?? null, options.grantNurseryIds ?? null, options.grantExpiresAt ?? null, options.targetMemberId ?? null]
)).id

const newRequest = async (family: Family, inviteId: string, name = 'New phone'): Promise<string> => {
  const invite = await one('update pairing_invites set consumed_at = now() where id = $1 returning purpose', [inviteId])
  return (await one(
    `insert into pairing_requests (invite_id, household_id, monitor_id, display_name, requested_credential_hash, fingerprint, purpose, expires_at)
     values ($1, $2, $3, $4, $5, '123 456', $6, now() + interval '1 day') returning id`,
    [inviteId, family.householdId, family.monitorId, name, hash(), invite.purpose])).id
}

const member = (memberId: string) => one(
  'select access_role::text as access_role, role::text as role, access_expires_at, removed_at, removed_by_member_id from members where id = $1', [memberId])
const activeDevices = async (memberId: string) =>
  (await one('select count(*)::int as count from devices where member_id = $1 and revoked_at is null', [memberId])).count
const roomOf = async (monitorId: string) => (await one('select room_name from monitors where id = $1', [monitorId])).room_name as string
const lastEvent = (householdId: string) => one('select kind, subject_member_id, detail from family_events where household_id = $1 order by id desc limit 1', [householdId])

describe.skipIf(!url)('family functions on Postgres', () => {
  beforeAll(async () => {
    const admin = new pg.Client({ connectionString: url })
    await admin.connect()
    await admin.query(`create schema ${schema}`)
    await admin.end()
    pool = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}`, max: 8 })
    const client = await pool.connect()
    try {
      await migrate(client)
    } finally {
      client.release()
    }
  })

  afterAll(async () => {
    await pool?.query(`drop schema ${schema} cascade`)
    await pool?.end()
  })

  describe('role model', () => {
    it('matches the TypeScript permission table exactly', async () => {
      for (const actor of MEMBER_ROLES) {
        for (const target of MEMBER_ROLES) {
          const row = await one('select family_role_manages($1, $2) as manages, family_can_grant($1, $2) as grants', [actor, target])
          expect({ actor, target, ...row }).toEqual({ actor, target, manages: roleManages(actor, target), grants: canGrant(actor, target) })
        }
      }
    })

    it('keeps the legacy role columns in sync when access roles change', async () => {
      const family = await newFamily()
      const person = await addMember(family, 'caregiver')
      expect(await one('select role::text as role from devices where id = $1', [person.deviceId])).toEqual({ role: 'viewer' })
      await pool.query(`update members set access_role = 'admin' where id = $1`, [person.memberId])
      expect((await member(person.memberId)).role).toBe('owner')
      expect(await one('select role::text as role from devices where id = $1', [person.deviceId])).toEqual({ role: 'owner' })
    })

    it('allows only one active owner per family and one active device per nursery', async () => {
      const family = await newFamily()
      await addMember(family, 'owner')
      await expect(addMember(family, 'owner')).rejects.toThrow(/members_one_owner_idx/)
      await expect(pool.query(`insert into devices (household_id, monitor_id, display_name, kind, credential_hash)
                               values ($1, $2, 'Second nursery device', 'nursery', $3)`, [family.householdId, family.monitorId, hash()]))
        .rejects.toThrow(/devices_one_nursery_device_idx/)
    })

    it('stores one sign-in identity per account, from Google or Apple', async () => {
      const [account, other, third] = await Promise.all([1, 2, 3].map(() => one('insert into accounts default values returning id')))
      await pool.query(`insert into account_identities (account_id, provider, subject) values ($1, 'google', 'g-1'), ($2, 'apple', 'a-1')`, [account.id, other.id])
      await expect(pool.query(`insert into account_identities (account_id, provider, subject) values ($1, 'facebook', 'f-1')`, [third.id]))
        .rejects.toThrow(/check/)
      await expect(pool.query(`insert into account_identities (account_id, provider, subject) values ($1, 'apple', 'a-1')`, [third.id]))
        .rejects.toThrow(/account_identities_provider_subject_key/)
      // One account is at most one active member of a family.
      const family = await newFamily()
      const first = await addMember(family, 'owner')
      const second = await addMember(family, 'caregiver')
      await pool.query('update members set account_id = $1 where id = $2', [account.id, first.memberId])
      await expect(pool.query('update members set account_id = $1 where id = $2', [account.id, second.memberId]))
        .rejects.toThrow(/members_one_account_per_family_idx/)
    })
  })

  describe('decide_join_request', () => {
    it('makes the first member of a family owner and the rest caregivers, with no cap', async () => {
      const family = await newFamily()
      const roles = []
      for (let index = 0; index < 6; index += 1) {
        const result = await call('decide_join_request', await newRequest(family, await newInvite(family)), family.nurseryDeviceId, 'approve')
        roles.push(result.accessRole)
      }
      expect(roles).toEqual(['owner', 'caregiver', 'caregiver', 'caregiver', 'caregiver', 'caregiver'])
    })

    it('lets an admin approve a caregiver an admin invited, scoped and with the invite recorded', async () => {
      const family = await newFamily()
      const second = await addNursery(family)
      await addMember(family, 'owner')
      const admin = await addMember(family, 'admin')
      const invite = await newInvite(family, { purpose: 'member', byDeviceId: admin.deviceId, byMemberId: admin.memberId, grantRole: 'caregiver', grantNurseryIds: [second] })
      const result = await call('decide_join_request', await newRequest(family, invite, 'Grandma'), admin.deviceId, 'approve')
      expect(result).toEqual(expect.objectContaining({ status: 'approved', accessRole: 'caregiver', role: 'viewer' }))
      expect(await one('select array_agg(monitor_id) as ids from member_nurseries where member_id = $1', [result.memberId])).toEqual({ ids: [second] })
      expect(await one('select invited_by_member_id, monitor_id from members m join devices d on d.member_id = m.id where m.id = $1', [result.memberId]))
        .toEqual({ invited_by_member_id: admin.memberId, monitor_id: second })
      expect(await lastEvent(family.householdId)).toEqual(expect.objectContaining({ kind: 'member_joined', subject_member_id: result.memberId }))
    })

    it('does not let an admin approve an admin invite, but lets the owner', async () => {
      const family = await newFamily()
      const owner = await addMember(family, 'owner')
      const admin = await addMember(family, 'admin')
      const request = await newRequest(family, await newInvite(family, { purpose: 'member', byDeviceId: owner.deviceId, byMemberId: owner.memberId, grantRole: 'admin' }))
      await expect(call('decide_join_request', request, admin.deviceId, 'approve')).rejects.toThrow('not authorized')
      expect(await call('decide_join_request', request, owner.deviceId, 'approve')).toEqual(expect.objectContaining({ accessRole: 'admin', role: 'owner' }))
    })

    it('does not let caregivers or sitters approve anything', async () => {
      const family = await newFamily()
      await addMember(family, 'owner')
      for (const role of ['caregiver', 'sitter'] as const) {
        const person = await addMember(family, role)
        await expect(call('decide_join_request', await newRequest(family, await newInvite(family)), person.deviceId, 'approve')).rejects.toThrow('not authorized')
      }
    })

    it('refuses an invite whose creator could not grant its role, was removed, or that was cancelled', async () => {
      const family = await newFamily()
      const owner = await addMember(family, 'owner')
      const caregiver = await addMember(family, 'caregiver')
      // Caregivers cannot invite; an invite that claims otherwise is dead.
      const forged = await newRequest(family, await newInvite(family, { purpose: 'member', byDeviceId: caregiver.deviceId, byMemberId: caregiver.memberId, grantRole: 'sitter' }))
      await expect(call('decide_join_request', forged, owner.deviceId, 'approve')).rejects.toThrow('inviter no longer has access')

      const admin = await addMember(family, 'admin')
      const fromAdmin = await newRequest(family, await newInvite(family, { purpose: 'member', byDeviceId: admin.deviceId, byMemberId: admin.memberId, grantRole: 'caregiver' }))
      await pool.query('update members set removed_at = now() where id = $1', [admin.memberId])
      await expect(call('decide_join_request', fromAdmin, owner.deviceId, 'approve')).rejects.toThrow('inviter no longer has access')

      const cancelledInvite = await newInvite(family, { purpose: 'member', byDeviceId: owner.deviceId, byMemberId: owner.memberId, grantRole: 'caregiver' })
      const cancelled = await newRequest(family, cancelledInvite)
      await pool.query('update pairing_invites set revoked_at = now() where id = $1', [cancelledInvite])
      await expect(call('decide_join_request', cancelled, owner.deviceId, 'approve')).rejects.toThrow('invite was cancelled')
      // Rejecting a dead request still works.
      expect(await call('decide_join_request', cancelled, owner.deviceId, 'reject')).toEqual({ status: 'rejected' })
    })

    it('gives a sitter the invite’s access window, and refuses one that has already ended', async () => {
      const family = await newFamily()
      const owner = await addMember(family, 'owner')
      const until = new Date(Date.now() + 3 * 3600_000).toISOString()
      const sitter = await call('decide_join_request',
        await newRequest(family, await newInvite(family, { purpose: 'member', byDeviceId: owner.deviceId, byMemberId: owner.memberId, grantRole: 'sitter', grantExpiresAt: until })),
        owner.deviceId, 'approve')
      expect(new Date((await member(sitter.memberId)).access_expires_at).toISOString()).toBe(until)

      const lateInvite = await newInvite(family, { purpose: 'member', byDeviceId: owner.deviceId, byMemberId: owner.memberId, grantRole: 'sitter', grantExpiresAt: until })
      const late = await newRequest(family, lateInvite)
      await pool.query(`update pairing_invites set grant_access_expires_at = now() - interval '1 minute' where id = $1`, [lateInvite])
      await expect(call('decide_join_request', late, owner.deviceId, 'approve')).rejects.toThrow('access window has ended')
    })

    it('adds a phone to an existing member for a device invite', async () => {
      const family = await newFamily()
      await addMember(family, 'owner')
      const caregiver = await addMember(family, 'caregiver')
      const request = await newRequest(family, await newInvite(family, { purpose: 'device', byDeviceId: caregiver.deviceId, byMemberId: caregiver.memberId, targetMemberId: caregiver.memberId }))
      const result = await call('decide_join_request', request, caregiver.deviceId, 'approve')
      expect(result).toEqual(expect.objectContaining({ memberId: caregiver.memberId, accessRole: 'caregiver' }))
      expect(await activeDevices(caregiver.memberId)).toBe(2)
      expect(await lastEvent(family.householdId)).toEqual(expect.objectContaining({ kind: 'device_added' }))
    })

    it('refuses an expired request and one from another family', async () => {
      const family = await newFamily()
      const other = await newFamily()
      const request = await newRequest(family, await newInvite(family))
      await expect(call('decide_join_request', request, other.nurseryDeviceId, 'approve')).rejects.toThrow('not pending')
      await pool.query(`update pairing_requests set expires_at = now() - interval '1 second' where id = $1`, [request])
      await expect(call('decide_join_request', request, family.nurseryDeviceId, 'approve')).rejects.toThrow('not pending')
    })

    it('serializes concurrent first approvals so a family gets exactly one owner', async () => {
      const family = await newFamily()
      const requests = await Promise.all([1, 2, 3, 4].map(async () => newRequest(family, await newInvite(family))))
      const results = await Promise.all(requests.map(request => call('decide_join_request', request, family.nurseryDeviceId, 'approve')))
      expect(results.map(result => result.accessRole).sort()).toEqual(['caregiver', 'caregiver', 'caregiver', 'owner'])
    })
  })

  describe('remove_member and leave_family', () => {
    it('lets the owner remove an admin, and removing someone cleans up everything they had', async () => {
      const family = await newFamily()
      const second = await addNursery(family)
      const owner = await addMember(family, 'owner')
      const admin = await addMember(family, 'admin')
      const extraDevice = await addDevice(family, admin.memberId)
      const theirInvite = await newInvite(family, { purpose: 'member', byDeviceId: admin.deviceId, byMemberId: admin.memberId, grantRole: 'sitter' })
      const theirOpenInvite = await newInvite(family, { purpose: 'member', byDeviceId: admin.deviceId, byMemberId: admin.memberId, grantRole: 'caregiver' })
      const theirPending = await newRequest(family, theirInvite)
      const rooms = [await roomOf(family.monitorId), await roomOf(second)]

      const result = await call('remove_member', owner.deviceId, admin.memberId)
      expect(result.previousRooms.sort()).toEqual(rooms.sort())
      expect(await roomOf(family.monitorId)).not.toBe(rooms[0])
      expect(await member(admin.memberId)).toEqual(expect.objectContaining({ removed_by_member_id: owner.memberId }))
      expect(await activeDevices(admin.memberId)).toBe(0)
      expect(await one('select revoked_by_member_id from devices where id = $1', [extraDevice])).toEqual({ revoked_by_member_id: owner.memberId })
      expect(await one('select status::text as status from pairing_requests where id = $1', [theirPending])).toEqual({ status: 'rejected' })
      expect((await one('select revoked_at from pairing_invites where id = $1', [theirOpenInvite])).revoked_at).not.toBeNull()
      expect(await lastEvent(family.householdId)).toEqual(expect.objectContaining({ kind: 'member_removed', subject_member_id: admin.memberId }))
    })

    it('lets an admin remove caregivers and sitters but not another admin or the owner', async () => {
      const family = await newFamily()
      const owner = await addMember(family, 'owner')
      const admin = await addMember(family, 'admin')
      const otherAdmin = await addMember(family, 'admin')
      const sitter = await addMember(family, 'sitter')
      await expect(call('remove_member', admin.deviceId, otherAdmin.memberId)).rejects.toThrow('not authorized')
      await expect(call('remove_member', admin.deviceId, owner.memberId)).rejects.toThrow('not authorized')
      await call('remove_member', admin.deviceId, sitter.memberId)
      expect((await member(sitter.memberId)).removed_at).not.toBeNull()
    })

    it('does not let caregivers, the nursery, another family or anyone on themself remove a member', async () => {
      const family = await newFamily()
      const owner = await addMember(family, 'owner')
      const caregiver = await addMember(family, 'caregiver')
      const sitter = await addMember(family, 'sitter')
      const other = await newFamily()
      const otherOwner = await addMember(other, 'owner')
      await expect(call('remove_member', caregiver.deviceId, sitter.memberId)).rejects.toThrow('not authorized')
      await expect(call('remove_member', family.nurseryDeviceId, sitter.memberId)).rejects.toThrow('not authorized')
      await expect(call('remove_member', otherOwner.deviceId, sitter.memberId)).rejects.toThrow('member not found')
      await expect(call('remove_member', owner.deviceId, owner.memberId)).rejects.toThrow('leave_family')
    })

    it('lets members leave, except the owner, and a removed member can no longer act', async () => {
      const family = await newFamily()
      const owner = await addMember(family, 'owner')
      const admin = await addMember(family, 'admin')
      await expect(call('leave_family', owner.deviceId)).rejects.toThrow('owner must transfer ownership first')
      const result = await call('leave_family', admin.deviceId)
      expect(result.previousRooms).toHaveLength(1)
      expect(await activeDevices(admin.memberId)).toBe(0)
      await expect(call('leave_family', admin.deviceId)).rejects.toThrow('not authorized')
    })
  })

  describe('revoke_device', () => {
    it('lets anyone revoke their own devices, including the current one, and keeps the member', async () => {
      const family = await newFamily()
      await addMember(family, 'owner')
      const sitter = await addMember(family, 'sitter')
      const result = await call('revoke_device', sitter.deviceId, sitter.deviceId)
      expect(result).toEqual(expect.objectContaining({ selfRevoked: true }))
      expect((await member(sitter.memberId)).removed_at).toBeNull()
    })

    it('lets the owner revoke an admin’s device and the nursery any device, but not an admin the owner’s', async () => {
      const family = await newFamily()
      const owner = await addMember(family, 'owner')
      const admin = await addMember(family, 'admin')
      const otherAdmin = await addMember(family, 'admin')
      await expect(call('revoke_device', admin.deviceId, owner.deviceId)).rejects.toThrow('not authorized')
      await expect(call('revoke_device', admin.deviceId, otherAdmin.deviceId)).rejects.toThrow('not authorized')
      const before = await roomOf(family.monitorId)
      expect((await call('revoke_device', owner.deviceId, admin.deviceId)).previousRooms).toEqual([before])
      expect((await call('revoke_device', family.nurseryDeviceId, owner.deviceId)).selfRevoked).toBe(false)
      await expect(call('revoke_device', owner.deviceId, family.nurseryDeviceId)).rejects.toThrow('not authorized')
    })

    it('only rotates the rooms a scoped member could watch', async () => {
      const family = await newFamily()
      const second = await addNursery(family)
      const owner = await addMember(family, 'owner')
      const sitter = await addMember(family, 'sitter')
      await pool.query('insert into member_nurseries (member_id, monitor_id) values ($1, $2)', [sitter.memberId, second])
      const untouched = await roomOf(family.monitorId)
      const result = await call('revoke_device', owner.deviceId, sitter.deviceId)
      expect(result.previousRooms).toHaveLength(1)
      expect(await roomOf(family.monitorId)).toBe(untouched)
    })
  })

  describe('transfer_ownership and change_member_role', () => {
    it('hands ownership over and makes the old owner an admin', async () => {
      const family = await newFamily()
      const owner = await addMember(family, 'owner')
      const caregiver = await addMember(family, 'caregiver')
      const sitter = await addMember(family, 'sitter')
      const admin = await addMember(family, 'admin')
      await expect(call('transfer_ownership', admin.deviceId, caregiver.memberId)).rejects.toThrow('not authorized')
      await expect(call('transfer_ownership', owner.deviceId, sitter.memberId)).rejects.toThrow('sitters cannot own a family')
      await call('transfer_ownership', owner.deviceId, caregiver.memberId)
      expect(await member(caregiver.memberId)).toEqual(expect.objectContaining({ access_role: 'owner', role: 'owner' }))
      expect(await member(owner.memberId)).toEqual(expect.objectContaining({ access_role: 'admin', role: 'owner' }))
      expect(await one(`select count(*)::int as count from members where household_id = $1 and access_role = 'owner'`, [family.householdId])).toEqual({ count: 1 })
    })

    it('only lets the owner promote, demote or change admins', async () => {
      const family = await newFamily()
      const owner = await addMember(family, 'owner')
      const admin = await addMember(family, 'admin')
      const otherAdmin = await addMember(family, 'admin')
      const caregiver = await addMember(family, 'caregiver')
      await expect(call('change_member_role', admin.deviceId, caregiver.memberId, 'admin', null)).rejects.toThrow('not authorized')
      await expect(call('change_member_role', admin.deviceId, otherAdmin.memberId, 'caregiver', null)).rejects.toThrow('not authorized')
      await expect(call('change_member_role', owner.deviceId, caregiver.memberId, 'owner', null)).rejects.toThrow('use transfer_ownership')
      await call('change_member_role', owner.deviceId, caregiver.memberId, 'admin', null)
      expect(await member(caregiver.memberId)).toEqual(expect.objectContaining({ access_role: 'admin', role: 'owner' }))
      await call('change_member_role', owner.deviceId, otherAdmin.memberId, 'caregiver', null)
      expect((await member(otherAdmin.memberId)).access_role).toBe('caregiver')
    })

    it('lets an admin move people between caregiver and sitter, with a sitter window', async () => {
      const family = await newFamily()
      await addMember(family, 'owner')
      const admin = await addMember(family, 'admin')
      const caregiver = await addMember(family, 'caregiver')
      const caregiverAsSelf = await addMember(family, 'caregiver')
      const until = new Date(Date.now() + 3600_000).toISOString()
      await call('change_member_role', admin.deviceId, caregiver.memberId, 'sitter', until)
      expect(new Date((await member(caregiver.memberId)).access_expires_at).toISOString()).toBe(until)
      await call('change_member_role', admin.deviceId, caregiver.memberId, 'caregiver', null)
      expect(await member(caregiver.memberId)).toEqual(expect.objectContaining({ access_role: 'caregiver', access_expires_at: null }))
      await expect(call('change_member_role', caregiverAsSelf.deviceId, caregiver.memberId, 'sitter', until)).rejects.toThrow('not authorized')
    })
  })

  describe('0003 fixes', () => {
    it('lets only the nursery make a new owner in an ownerless family', async () => {
      const family = await newFamily()
      const admin = await addMember(family, 'admin')
      const byAdmin = await call('decide_join_request', await newRequest(family, await newInvite(family, { byDeviceId: admin.deviceId, byMemberId: admin.memberId })), admin.deviceId, 'approve')
      expect(byAdmin.accessRole).toBe('caregiver')
      const byNursery = await call('decide_join_request', await newRequest(family, await newInvite(family)), family.nurseryDeviceId, 'approve')
      expect(byNursery.accessRole).toBe('owner')
    })

    it('refuses to add a phone to a sitter whose window has ended', async () => {
      const family = await newFamily()
      const owner = await addMember(family, 'owner')
      const sitter = await addMember(family, 'sitter', new Date(Date.now() + 3600_000).toISOString())
      const request = await newRequest(family, await newInvite(family, { purpose: 'device', byDeviceId: owner.deviceId, byMemberId: owner.memberId, targetMemberId: sitter.memberId }))
      await pool.query(`update members set access_expires_at = now() - interval '1 second' where id = $1`, [sitter.memberId])
      await expect(call('decide_join_request', request, owner.deviceId, 'approve')).rejects.toThrow('not authorized')
      await expect(call('decide_join_request', request, family.nurseryDeviceId, 'approve')).rejects.toThrow('member not found')
      expect(await activeDevices(sitter.memberId)).toBe(1)
    })

    it('does not let a sitter add a phone for themself', async () => {
      const family = await newFamily()
      await addMember(family, 'owner')
      const sitter = await addMember(family, 'sitter', new Date(Date.now() + 3600_000).toISOString())
      const request = await newRequest(family, await newInvite(family, { purpose: 'device', byDeviceId: sitter.deviceId, byMemberId: sitter.memberId, targetMemberId: sitter.memberId }))
      await expect(call('decide_join_request', request, sitter.deviceId, 'approve')).rejects.toThrow('not authorized')
      // Even the nursery can't approve an invite the sitter could not have made.
      await expect(call('decide_join_request', request, family.nurseryDeviceId, 'approve')).rejects.toThrow('inviter no longer has access')
      expect(await activeDevices(sitter.memberId)).toBe(1)
    })

    it('clears nursery scoping when someone becomes an admin or the owner', async () => {
      const family = await newFamily()
      const second = await addNursery(family)
      const owner = await addMember(family, 'owner')
      const toAdmin = await addMember(family, 'caregiver')
      const toOwner = await addMember(family, 'caregiver')
      const stays = await addMember(family, 'caregiver')
      for (const person of [toAdmin, toOwner, stays]) {
        await pool.query('insert into member_nurseries (member_id, monitor_id) values ($1, $2)', [person.memberId, second])
      }
      const scope = async (memberId: string) =>
        (await pool.query('select member_nursery_ids($1) as id', [memberId])).rows.map(row => row.id).sort()
      const everything = [family.monitorId, second].sort()

      await call('change_member_role', owner.deviceId, toAdmin.memberId, 'admin', null)
      await call('change_member_role', owner.deviceId, stays.memberId, 'sitter', new Date(Date.now() + 3600_000).toISOString())
      await call('transfer_ownership', owner.deviceId, toOwner.memberId)
      expect(await scope(toAdmin.memberId)).toEqual(everything)
      expect(await scope(toOwner.memberId)).toEqual(everything)
      expect(await scope(stays.memberId)).toEqual([second])
    })

    it('does not let the nursery device of a removed nursery act', async () => {
      const family = await newFamily()
      await pool.query('update monitors set removed_at = now() where id = $1', [family.monitorId])
      await expect(call('decide_join_request', await newRequest(family, await newInvite(family)), family.nurseryDeviceId, 'approve')).rejects.toThrow('not authorized')
    })
  })

  describe('expire_sitters', () => {
    it('removes sitters whose window ended, revokes their devices and returns their rooms', async () => {
      const family = await newFamily()
      await addMember(family, 'owner')
      const expired = await addMember(family, 'sitter', new Date(Date.now() + 60_000).toISOString())
      const current = await addMember(family, 'sitter', new Date(Date.now() + 3600_000).toISOString())
      await pool.query(`update members set access_expires_at = now() - interval '1 second' where id = $1`, [expired.memberId])
      const room = await roomOf(family.monitorId)

      const result = await call('expire_sitters')
      expect(result.expiredMembers).toBeGreaterThanOrEqual(1)
      expect(result.previousRooms).toContain(room)
      expect(await activeDevices(expired.memberId)).toBe(0)
      expect(await member(expired.memberId)).toEqual(expect.objectContaining({ removed_by_member_id: null }))
      expect((await member(current.memberId)).removed_at).toBeNull()
      expect(await lastEvent(family.householdId)).toEqual(expect.objectContaining({ kind: 'sitter_expired' }))
    })
  })
})
