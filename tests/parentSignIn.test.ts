// db/migrations/0005_parent_sign_in.sql: connecting an account, signing in on
// another device, and ending both. Also that the migration changes nothing for
// a family that exists already, and that it can be taken back. Runs only when
// MONITOR_TEST_DATABASE_URL points at a disposable database.
import { randomUUID } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { compareCounts, countRows, runChecks } from '../scripts/lib/family-access-checks.mjs'
import { migrate, migrationSql, rollBack } from '../scripts/lib/migrations.mjs'
import type { MemberRole } from '../netlify/functions/_lib/permissions'

const MIGRATION = '0005_parent_sign_in.sql'
const url = process.env.MONITOR_TEST_DATABASE_URL
const schemas: string[] = []
const pools: pg.Pool[] = []
let pool: pg.Pool

const freshSchema = async (through?: string): Promise<pg.Pool> => {
  const schema = `parent_sign_in_${randomUUID().replace(/-/g, '')}`
  schemas.push(schema)
  const admin = new pg.Client({ connectionString: url })
  await admin.connect()
  await admin.query(`create schema ${schema}`)
  await admin.end()
  const created = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}`, max: 8 })
  pools.push(created)
  await inOneClient(created, client => migrate(client, { through }))
  return created
}
const inOneClient = async <T>(from: pg.Pool, work: (client: pg.PoolClient) => Promise<T>): Promise<T> => {
  const client = await from.connect()
  try {
    return await work(client)
  } finally {
    client.release()
  }
}

const one = async <T = Record<string, any>>(sql: string, params: unknown[] = []): Promise<T> => (await pool.query(sql, params)).rows[0] as T
const call = async (fn: string, ...args: unknown[]): Promise<any> =>
  (await one(`select ${fn}(${args.map((_, index) => `$${index + 1}`).join(', ')}) as result`, args)).result
const secret = () => randomUUID() + randomUUID()

interface Family { householdId: string; monitorId: string; nurseryDeviceId: string }
interface Person { memberId: string; deviceId: string }
interface Google { provider: 'google' | 'apple'; subject: string }

const google = (): Google => ({ provider: 'google', subject: randomUUID() })
const apple = (): Google => ({ provider: 'apple', subject: randomUUID() })

const addRoom = async (householdId: string, name = 'Nursery', order = 0): Promise<string> =>
  (await one('insert into monitors (household_id, room_name, display_name, sort_order) values ($1, new_monitor_room_name(), $2, $3) returning id', [householdId, name, order])).id
const newFamily = async (): Promise<Family> => {
  const householdId = (await one('insert into households default values returning id')).id
  const monitorId = await addRoom(householdId)
  const nurseryDeviceId = (await one(`insert into devices (household_id, monitor_id, display_name, kind, credential_hash)
                                      values ($1, $2, 'Nursery device', 'nursery', $3) returning id`, [householdId, monitorId, secret()])).id
  return { householdId, monitorId, nurseryDeviceId }
}
const addDevice = async (family: Family, memberId: string): Promise<string> =>
  (await one(`insert into devices (household_id, monitor_id, member_id, display_name, kind, credential_hash)
              values ($1, $2, $3, 'Phone', 'member', $4) returning id`, [family.householdId, family.monitorId, memberId, secret()])).id
const addMember = async (family: Family, role: MemberRole, name = `${role} person`): Promise<Person> => {
  const memberId = (await one('insert into members (household_id, display_name, access_role) values ($1, $2, $3) returning id', [family.householdId, name, role])).id
  return { memberId, deviceId: await addDevice(family, memberId) }
}
const limitTo = (person: Person, monitorId: string) =>
  pool.query('insert into member_nurseries (member_id, monitor_id) values ($1, $2)', [person.memberId, monitorId])

/** A sign-in that came back from the provider. */
const prove = async (who: Google, connecting: string | null = null) => {
  const proven = { secret: secret(), completion: secret() }
  await pool.query(`insert into account_sign_ins (provider, state_hash, device_secret_hash, connecting_device_id, subject, completion_hash)
                    values ($1, $2, $3, $4, $5, $6)`, [who.provider, secret(), proven.secret, connecting, who.subject, proven.completion])
  return proven
}
const connect = async (deviceId: string, who: Google, confirmed: string | null = null) => {
  const proven = await prove(who, deviceId)
  return call('connect_account', deviceId, proven.secret, proven.completion, confirmed)
}
const signIn = async (who: Google, household: string | null = null) => {
  const proven = await prove(who)
  return call('complete_sign_in', proven.secret, proven.completion, 'New phone', household)
}

const member = (id: string) => one('select access_role::text as role, account_id, removed_at from members where id = $1', [id])
const device = (id: string) => one('select member_id, role::text as role, revoked_at from devices where id = $1', [id])
const roomName = async (id: string) => (await one('select room_name from monitors where id = $1', [id])).room_name
const events = async (family: Family) =>
  (await pool.query('select kind from family_events where household_id = $1 order by id', [family.householdId])).rows.map(row => row.kind)
const accountsOf = async (who: Google) => (await one('select count(*)::int as count from account_identities where subject = $1', [who.subject])).count

describe('0005 never touches an email address', () => {
  it('in the migration or in any handler', () => {
    const withoutComments = migrationSql(MIGRATION).replace(/--.*$/gm, '')
    expect(withoutComments).not.toMatch(/email/i)
    const folder = new URL('../netlify/functions/', import.meta.url)
    for (const file of readdirSync(folder, { recursive: true, encoding: 'utf8' }).filter(name => name.endsWith('.ts'))) {
      expect(readFileSync(new URL(file, folder), 'utf8'), file).not.toMatch(/email_verified|email_is_private_relay|\bemail\s*[,=]/)
    }
  })
})

describe.skipIf(!url)('parent sign-in on Postgres', () => {
  beforeAll(async () => { pool = await freshSchema() })
  afterAll(async () => {
    await Promise.all(pools.map(item => item.end()))
    const admin = new pg.Client({ connectionString: url })
    await admin.connect()
    for (const schema of schemas) await admin.query(`drop schema if exists ${schema} cascade`)
    await admin.end()
  })

  describe('signing in', () => {
    it('gives a stranger nothing, and keeps nothing about them', async () => {
      await newFamily()
      const stranger = google()
      expect(await signIn(stranger)).toEqual({ status: 'no_family' })
      expect(await accountsOf(stranger)).toBe(0)
      expect(await one('select count(*)::int as count from account_sign_ins where subject = $1', [stranger.subject])).toEqual({ count: 0 })
    })

    it('links a new device to the person whose account it is, with their role', async () => {
      const family = await newFamily()
      const owner = await addMember(family, 'owner')
      const me = google()
      expect(await connect(owner.deviceId, me)).toEqual({ status: 'connected' })
      const signedIn = await signIn(me)
      expect(signedIn).toMatchObject({ status: 'signed_in', householdId: family.householdId, monitorId: family.monitorId, role: 'owner', displayName: 'New phone' })
      expect(await device(signedIn.deviceId)).toMatchObject({ member_id: owner.memberId, revoked_at: null })
      expect(await events(family)).toEqual(['account_connected', 'device_signed_in'])
      // The provider's user ID, and no address.
      expect(await one('select email, email_verified, email_is_private_relay from account_identities where subject = $1', [me.subject]))
        .toEqual({ email: null, email_verified: false, email_is_private_relay: false })
    })

    it('gives the same device again after a lost answer, also when both arrive at once', async () => {
      const family = await newFamily()
      const owner = await addMember(family, 'owner')
      const me = google()
      await connect(owner.deviceId, me)
      const proven = await prove(me)
      const finish = () => call('complete_sign_in', proven.secret, proven.completion, 'New phone', null)
      const [first, second] = await Promise.all([finish(), finish()])
      expect(second).toEqual(first)
      expect(await finish()).toEqual(first)
      expect(await one('select count(*)::int as count from devices where member_id = $1', [owner.memberId])).toEqual({ count: 2 })
    })

    it('needs both secrets, in time, and a sign-in that was meant for it', async () => {
      const family = await newFamily()
      const owner = await addMember(family, 'owner')
      const me = google()
      await connect(owner.deviceId, me)
      const mine = await prove(me)
      const theirs = await prove(google())
      await expect(call('complete_sign_in', theirs.secret, mine.completion, 'X', null)).rejects.toThrow('sign-in not found')
      await expect(call('complete_sign_in', mine.secret, theirs.completion, 'X', null)).rejects.toThrow('sign-in not found')
      await expect(call('connect_account', owner.deviceId, mine.secret, mine.completion, null)).rejects.toThrow('sign-in not found')
      const forConnecting = await prove(me, owner.deviceId)
      await expect(call('complete_sign_in', forConnecting.secret, forConnecting.completion, 'X', null)).rejects.toThrow('sign-in not found')
      const other = await addMember(family, 'caregiver')
      await expect(call('connect_account', other.deviceId, forConnecting.secret, forConnecting.completion, null)).rejects.toThrow('sign-in not found')
      await pool.query(`update account_sign_ins set expires_at = now() where device_secret_hash = $1`, [mine.secret])
      await expect(call('complete_sign_in', mine.secret, mine.completion, 'X', null)).rejects.toThrow('sign-in not found')
      // One the provider hasn't answered has no second secret to give.
      const unanswered = secret()
      await pool.query(`insert into account_sign_ins (provider, state_hash, device_secret_hash) values ('google', $1, $2)`, [secret(), unanswered])
      await expect(call('complete_sign_in', unanswered, null, 'X', null)).rejects.toThrow('sign-in not found')
    })

    it('asks which family when there are two, and tells them apart by their rooms', async () => {
      const [first, second, foreign] = [await newFamily(), await newFamily(), await newFamily()]
      await addRoom(second.householdId, 'Attic', 1)
      const me = google()
      await connect((await addMember(first, 'owner', 'Sam')).deviceId, me)
      const there = await addMember(second, 'caregiver', 'Uncle Sam')
      await connect(there.deviceId, me)
      const proven = await prove(me)
      const asked = await call('complete_sign_in', proven.secret, proven.completion, 'New phone', null)
      expect(asked).toEqual({ status: 'choose_family', families: [
        { householdId: first.householdId, familyName: 'Our family', memberName: 'Sam', nurseryNames: ['Nursery'] },
        { householdId: second.householdId, familyName: 'Our family', memberName: 'Uncle Sam', nurseryNames: ['Nursery', 'Attic'] }
      ] })
      const chosen = await call('complete_sign_in', proven.secret, proven.completion, 'New phone', second.householdId)
      expect(chosen).toMatchObject({ status: 'signed_in', householdId: second.householdId, role: 'viewer' })
      expect((await device(chosen.deviceId)).member_id).toBe(there.memberId)
      expect(await signIn(me, foreign.householdId)).toEqual({ status: 'no_family' })
    })

    it('opens the first room the person may watch', async () => {
      const family = await newFamily()
      const attic = await addRoom(family.householdId, 'Attic', 1)
      const person = await addMember(family, 'caregiver')
      await limitTo(person, attic)
      const me = google()
      await connect(person.deviceId, me)
      expect((await signIn(me)).monitorId).toBe(attic)
    })
  })

  describe('connecting', () => {
    it('is refused to a nursery, a babysitter, a removed person and a revoked phone', async () => {
      const family = await newFamily()
      const sitter = await addMember(family, 'sitter')
      const removed = await addMember(family, 'caregiver')
      const revoked = await addMember(family, 'caregiver')
      await addDevice(family, revoked.memberId)
      const owner = await addMember(family, 'owner')
      await call('remove_member', owner.deviceId, removed.memberId)
      await call('revoke_device', owner.deviceId, revoked.deviceId)
      for (const id of [family.nurseryDeviceId, sitter.deviceId, removed.deviceId, revoked.deviceId]) {
        const me = google()
        await expect(connect(id, me)).rejects.toThrow('not authorized')
        expect(await accountsOf(me)).toBe(0)
      }
    })

    it('takes Google and Apple for one person, but not two of a kind or somebody else’s', async () => {
      const family = await newFamily()
      const [owner, other] = [await addMember(family, 'owner'), await addMember(family, 'caregiver')]
      const [mine, alsoMine, theirs] = [google(), apple(), google()]
      await connect(owner.deviceId, mine)
      await connect(owner.deviceId, alsoMine)
      expect(await connect(owner.deviceId, mine)).toEqual({ status: 'connected' })
      expect(await signIn(alsoMine)).toMatchObject({ status: 'signed_in', role: 'owner' })
      await expect(connect(owner.deviceId, google())).rejects.toThrow('another account is connected')
      await connect(other.deviceId, theirs)
      await expect(connect(owner.deviceId, theirs)).rejects.toThrow('another account is connected')
    })
  })

  describe('one person listed twice', () => {
    it('asks first, naming both, and changes nothing until then', async () => {
      const family = await newFamily()
      const [owner, again] = [await addMember(family, 'owner', 'Sam'), await addMember(family, 'caregiver', 'Sam’s iPad')]
      const me = google()
      await connect(owner.deviceId, me)
      const proven = await prove(me, again.deviceId)
      const finish = (confirmed: string | null) => call('connect_account', again.deviceId, proven.secret, proven.completion, confirmed)
      const question = {
        status: 'confirm_merge',
        from: { memberId: again.memberId, name: 'Sam’s iPad', accessRole: 'caregiver' },
        into: { memberId: owner.memberId, name: 'Sam', accessRole: 'owner' }
      }
      expect(await finish(null)).toEqual(question)
      // A yes to somebody else is not a yes to this.
      expect(await finish(again.memberId)).toEqual(question)
      expect(await device(again.deviceId)).toMatchObject({ member_id: again.memberId, role: 'viewer' })
      expect(await events(family)).toEqual(['account_connected'])

      const room = await roomName(family.monitorId)
      expect(await finish(owner.memberId)).toEqual({ status: 'merged', memberId: owner.memberId, name: 'Sam', accessRole: 'owner', role: 'owner' })
      expect(await device(again.deviceId)).toEqual({ member_id: owner.memberId, role: 'owner', revoked_at: null })
      expect((await member(again.memberId)).removed_at).not.toBeNull()
      expect((await member(owner.memberId)).role).toBe('owner')
      // Nobody who is watching is dropped.
      expect(await roomName(family.monitorId)).toBe(room)
      expect((await inOneClient(pool, runChecks)).failures).toEqual([])
    })

    it('never raises the connected entry: an owner’s phone can’t hand its role to a lesser account', async () => {
      for (const [mine, connected] of [['owner', 'admin'], ['owner', 'caregiver'], ['admin', 'caregiver']] as const) {
        const family = await newFamily()
        const [borrowed, lesser] = [await addMember(family, mine), await addMember(family, connected)]
        const me = google()
        await connect(lesser.deviceId, me)
        await expect(connect(borrowed.deviceId, me)).rejects.toThrow('connected entry has less access')
        await expect(connect(borrowed.deviceId, me, lesser.memberId)).rejects.toThrow('connected entry has less access')
        expect((await member(lesser.memberId)).role).toBe(connected)
        expect(await device(borrowed.deviceId)).toMatchObject({ member_id: borrowed.memberId, revoked_at: null })
      }
    })

    it('never opens a room, or loses one, that the connected person doesn’t have', async () => {
      const family = await newFamily()
      const attic = await addRoom(family.householdId, 'Attic', 1)
      const [everywhere, limited] = [await addMember(family, 'caregiver'), await addMember(family, 'caregiver')]
      await limitTo(limited, attic)
      const me = google()
      await connect(limited.deviceId, me)
      await expect(connect(everywhere.deviceId, me, limited.memberId)).rejects.toThrow('connected entry has less access')
    })

    it('moves only the phone that proved the account: the entry’s other phones gain nothing', async () => {
      const family = await newFamily()
      const [admin, twoPhones] = [await addMember(family, 'admin'), await addMember(family, 'caregiver')]
      const lent = await addDevice(family, twoPhones.memberId)
      const me = google()
      await connect(admin.deviceId, me)
      expect(await connect(twoPhones.deviceId, me, admin.memberId)).toMatchObject({ status: 'merged' })
      expect(await device(lent)).toEqual({ member_id: twoPhones.memberId, role: 'viewer', revoked_at: null })
      expect((await member(twoPhones.memberId)).removed_at).toBeNull()
    })

    it('gives a babysitter nothing, on either side', async () => {
      const family = await newFamily()
      const [admin, sitter, caregiver] = [await addMember(family, 'admin'), await addMember(family, 'sitter'), await addMember(family, 'caregiver')]
      const [adminAccount, demotedAccount] = [google(), google()]
      await connect(admin.deviceId, adminAccount)
      // A babysitter's phone, even with an admin's account.
      await expect(connect(sitter.deviceId, adminAccount, admin.memberId)).rejects.toThrow('not authorized')
      expect(await device(sitter.deviceId)).toMatchObject({ member_id: sitter.memberId, role: 'viewer' })
      // Somebody who became one after connecting.
      await connect(caregiver.deviceId, demotedAccount)
      await call('change_member_role', admin.deviceId, caregiver.memberId, 'sitter', new Date(Date.now() + 3600_000).toISOString())
      expect(await signIn(demotedAccount)).toEqual({ status: 'no_family' })
      const third = await addMember(family, 'caregiver')
      await expect(connect(third.deviceId, demotedAccount, caregiver.memberId)).rejects.toThrow('connected entry has less access')
    })

    it('gives a removed person nothing: their account opens no device and merges with nobody', async () => {
      const family = await newFamily()
      const [owner, gone] = [await addMember(family, 'owner'), await addMember(family, 'admin')]
      const me = google()
      await connect(gone.deviceId, me)
      const underWay = await prove(me)
      const second = await signIn(me)
      await call('remove_member', owner.deviceId, gone.memberId)
      expect((await device(second.deviceId)).revoked_at).not.toBeNull()
      expect(await accountsOf(me)).toBe(0)
      expect(await call('complete_sign_in', underWay.secret, underWay.completion, 'X', null)).toEqual({ status: 'no_family' })
      await expect(connect(gone.deviceId, me)).rejects.toThrow('not authorized')
      // Invited again, as less than before: that is all they are.
      const back = await addMember(family, 'caregiver')
      expect(await connect(back.deviceId, me)).toEqual({ status: 'connected' })
      expect(await signIn(me)).toMatchObject({ status: 'signed_in', role: 'viewer' })
    })

    it('keeps the invitations this phone sent, and ends those that would add a phone to the entry that is gone', async () => {
      const family = await newFamily()
      const [owner, again] = [await addMember(family, 'owner'), await addMember(family, 'admin')]
      const invite = async (purpose: string, target: string | null) => (await one(
        `insert into pairing_invites (household_id, created_by_device_id, created_by_member_id, invite_hash, expires_at, purpose, grant_role, target_member_id)
         values ($1, $2, $3, $4, now() + interval '1 day', $5, $6, $7) returning id`,
        [family.householdId, again.deviceId, again.memberId, secret(), purpose, purpose === 'member' ? 'caregiver' : null, target])).id
      const [forGrandma, forMyself] = [await invite('member', null), await invite('device', again.memberId)]
      const me = google()
      await connect(owner.deviceId, me)
      await connect(again.deviceId, me, owner.memberId)
      expect(await one('select created_by_member_id, revoked_at from pairing_invites where id = $1', [forGrandma]))
        .toEqual({ created_by_member_id: owner.memberId, revoked_at: null })
      expect((await one('select revoked_at from pairing_invites where id = $1', [forMyself])).revoked_at).not.toBeNull()
    })
  })

  describe('ending it', () => {
    it('signs out one device without touching the others or the rooms', async () => {
      const family = await newFamily()
      const owner = await addMember(family, 'owner')
      const me = google()
      await connect(owner.deviceId, me)
      const second = await signIn(me)
      const room = await roomName(family.monitorId)
      expect(await call('sign_out_device', second.deviceId)).toEqual({ memberStays: true })
      expect((await device(owner.deviceId)).revoked_at).toBeNull()
      // The last one: the account is the way back, as the owner.
      expect(await call('sign_out_device', owner.deviceId)).toEqual({ memberStays: true })
      expect(await signIn(me)).toMatchObject({ status: 'signed_in', role: 'owner' })
      expect(await roomName(family.monitorId)).toBe(room)
      await expect(call('sign_out_device', family.nurseryDeviceId)).rejects.toThrow('not authorized')
    })

    it('ends the entry of somebody without an account when their last device signs out', async () => {
      const family = await newFamily()
      const owner = await addMember(family, 'owner')
      expect(await call('sign_out_device', owner.deviceId)).toEqual({ memberStays: false })
      expect((await member(owner.memberId)).removed_at).not.toBeNull()
    })

    it('revoking a connected person’s last phone leaves them in the family; a lost one also disconnects the account', async () => {
      const family = await newFamily()
      const [owner, person] = [await addMember(family, 'owner'), await addMember(family, 'caregiver')]
      const me = google()
      await connect(person.deviceId, me)
      const room = await roomName(family.monitorId)
      expect((await call('revoke_monitor_device', owner.deviceId, person.deviceId, null)).previousRooms).toEqual([room])
      expect((await member(person.memberId)).removed_at).toBeNull()
      const next = await signIn(me)
      expect(next.status).toBe('signed_in')

      const kept = await signIn(me)
      await call('revoke_lost_device', owner.deviceId, next.deviceId)
      expect((await device(kept.deviceId)).revoked_at).toBeNull()
      expect(await signIn(me)).toEqual({ status: 'no_family' })
      expect(await accountsOf(me)).toBe(0)
      // Nothing left to come back with.
      await call('revoke_lost_device', owner.deviceId, kept.deviceId)
      expect((await member(person.memberId)).removed_at).not.toBeNull()
    })

    it('lets the nursery device cut off a lost owner’s phone, so the next phone becomes the owner', async () => {
      const family = await newFamily()
      const owner = await addMember(family, 'owner')
      const me = google()
      await connect(owner.deviceId, me)
      await call('revoke_lost_device', family.nurseryDeviceId, owner.deviceId)
      expect((await member(owner.memberId)).removed_at).not.toBeNull()
      expect(await signIn(me)).toEqual({ status: 'no_family' })
    })

    it('disconnects only for those who may revoke that person’s devices', async () => {
      const family = await newFamily()
      const [owner, admin, caregiver] = [await addMember(family, 'owner'), await addMember(family, 'admin'), await addMember(family, 'caregiver')]
      await connect(owner.deviceId, google())
      await connect(caregiver.deviceId, google())
      for (const actor of [admin, caregiver]) await expect(call('disconnect_account', actor.deviceId, owner.memberId)).rejects.toThrow('not authorized')
      await expect(call('revoke_lost_device', admin.deviceId, owner.deviceId)).rejects.toThrow('not authorized')
      const outside = await addMember(await newFamily(), 'owner')
      await expect(call('disconnect_account', outside.deviceId, caregiver.memberId)).rejects.toThrow('member not found')
      await call('disconnect_account', admin.deviceId, caregiver.memberId)
      expect((await device(caregiver.deviceId)).revoked_at).toBeNull()
      await call('disconnect_account', owner.deviceId, owner.memberId)
      await expect(call('disconnect_account', owner.deviceId, owner.memberId)).rejects.toThrow('no account connected')
    })

    it('deletes an account in every family, and leaves linked devices linked', async () => {
      const [first, second, third] = [await newFamily(), await newFamily(), await newFamily()]
      const [here, there, nowhere] = [await addMember(first, 'owner'), await addMember(second, 'caregiver'), await addMember(third, 'owner')]
      const me = google()
      for (const person of [here, there, nowhere]) await connect(person.deviceId, me)
      await connect(here.deviceId, apple())
      await call('sign_out_device', nowhere.deviceId)
      await prove(me)
      await call('delete_account', here.deviceId)
      expect(await accountsOf(me)).toBe(0)
      expect(await one('select count(*)::int as count from account_sign_ins where subject = $1', [me.subject])).toEqual({ count: 0 })
      for (const person of [here, there]) {
        expect((await device(person.deviceId)).revoked_at).toBeNull()
        expect(await member(person.memberId)).toMatchObject({ account_id: null, removed_at: null })
      }
      // Without a device or an account nobody could be that owner again.
      expect((await member(nowhere.memberId)).removed_at).not.toBeNull()
      await expect(call('delete_account', here.deviceId)).rejects.toThrow('no account connected')
      await expect(call('delete_account', first.nurseryDeviceId)).rejects.toThrow('not authorized')
      expect(await one('select count(*)::int as count from accounts a where not exists (select 1 from members m where m.account_id = a.id)')).toEqual({ count: 0 })
    })

    it('lets nobody in who is removed at the same moment', async () => {
      const family = await newFamily()
      const [owner, person] = [await addMember(family, 'owner'), await addMember(family, 'caregiver')]
      const me = google()
      await connect(person.deviceId, me)
      const proven = await prove(me)
      await inOneClient(pool, async client => {
        await client.query('begin')
        await client.query('select remove_member($1, $2)', [owner.deviceId, person.memberId])
        const signingIn = call('complete_sign_in', proven.secret, proven.completion, 'X', null)
        await new Promise(resolve => setTimeout(resolve, 200))
        await client.query('commit')
        expect(await signingIn).toEqual({ status: 'no_family' })
      })
      expect(await one('select count(*)::int as count from devices where member_id = $1 and revoked_at is null', [person.memberId])).toEqual({ count: 0 })
    })
  })

  describe('the migration', () => {
    /** Everything the schema is made of, as Postgres describes it. */
    const shape = async (from: pg.Pool) => {
      const all = async (sql: string) => (await from.query(sql)).rows
      return {
        columns: await all(`select table_name, column_name, data_type, udt_name, is_nullable, column_default from information_schema.columns
                             where table_schema = current_schema() order by table_name, ordinal_position`),
        functions: await all(`select replace(pg_get_functiondef(p.oid), current_schema() || '.', '') as body from pg_proc p
                               where pronamespace = current_schema()::regnamespace order by proname, p.oid::regprocedure::text`),
        triggers: await all(`select replace(pg_get_triggerdef(t.oid), current_schema() || '.', '') as body from pg_trigger t join pg_class c on c.oid = t.tgrelid
                              where c.relnamespace = current_schema()::regnamespace and not tgisinternal order by tgname`),
        indexes: await all(`select replace(indexdef, current_schema() || '.', '') as body from pg_indexes where schemaname = current_schema() order by indexname`),
        constraints: await all(`select conrelid::regclass::text as on_table, conname, pg_get_constraintdef(oid) as body from pg_constraint
                                 where connamespace = current_schema()::regnamespace order by 1, 2`)
      }
    }
    const rows = async (from: pg.Pool) => Object.fromEntries(await Promise.all(
      ['households', 'monitors', 'members', 'devices', 'pairing_invites', 'pairing_requests', 'family_events', 'accounts', 'account_identities']
        .map(async table => [table, (await from.query(`select to_jsonb(t) as row from ${table} t order by id`)).rows])))

    it('changes no row and no existing column, comes back out without a trace, and goes in again', async () => {
      const shared = pool
      pool = await freshSchema('0004_nursery_claim.sql')
      try {
        const family = await newFamily()
        const owner = await addMember(family, 'owner')
        const gone = await addMember(family, 'caregiver')
        await addMember(family, 'sitter')
        await call('revoke_monitor_device', owner.deviceId, gone.deviceId, null)
        const before = { shape: await shape(pool), rows: await rows(pool), counts: await inOneClient(pool, countRows) }

        expect(await inOneClient(pool, client => migrate(client))).toEqual([MIGRATION])
        expect(await rows(pool)).toEqual(before.rows)
        expect(compareCounts(before.counts, await inOneClient(pool, countRows))).toEqual([])
        expect((await inOneClient(pool, runChecks)).failures).toEqual([])
        const columns = (await shape(pool)).columns
        expect(columns.filter(column => column.table_name !== 'account_sign_ins')).toEqual(before.shape.columns)

        // The same call by the handlers that are live now, for somebody without an account.
        const another = await addMember(family, 'caregiver')
        await call('revoke_monitor_device', owner.deviceId, another.deviceId, null)
        expect((await member(another.memberId)).removed_at).not.toBeNull()

        const me = google()
        await connect(owner.deviceId, me)
        const signedOut = await addMember(family, 'admin')
        await connect(signedOut.deviceId, google())
        await call('sign_out_device', signedOut.deviceId)

        await inOneClient(pool, client => rollBack(client, MIGRATION))
        expect(await shape(pool)).toEqual(before.shape)
        expect((await device(owner.deviceId)).revoked_at).toBeNull()
        expect((await member(signedOut.memberId)).removed_at).not.toBeNull()
        await expect(inOneClient(pool, client => rollBack(client, MIGRATION))).rejects.toThrow('not the newest')

        expect(await inOneClient(pool, client => migrate(client))).toEqual([MIGRATION])
        expect(await signIn(me)).toMatchObject({ status: 'signed_in', role: 'owner' })
      } finally {
        pool = shared
      }
    })
  })
})
