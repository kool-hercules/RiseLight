// db/migrations/0005_parent_sign_in.sql: connecting an account, signing in on
// another device, and ending both. Also that the migration changes nothing for
// a family that exists already, and that it can be taken back. Runs only when
// MONITOR_TEST_DATABASE_URL points at a disposable database.
import { randomUUID } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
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
/** Deletes the account, with a fresh sign-in as `who`. */
const deleteAccount = async (deviceId: string, who: Google) => {
  const proven = await prove(who, deviceId)
  return call('delete_account', deviceId, proven.secret, proven.completion)
}
/** Holds a family's lock while `during` starts, then lets go. */
const whileLocked = async <T>(family: Family, during: () => Promise<T>): Promise<T> => inOneClient(pool, async client => {
  await client.query('begin')
  await client.query('select 1 from households where id = $1 for update', [family.householdId])
  const started = during()
  started.catch(() => undefined)
  await vi.waitFor(async () => expect((await one(`select count(*)::int as count from pg_stat_activity where wait_event_type = 'Lock' and pid <> pg_backend_pid()
    and query like '%complete_sign_in%'`)).count).toBeGreaterThanOrEqual(2), { timeout: 10_000 })
  await client.query('commit')
  return started
})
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

    it('looks again for an answered request once it has the family to itself', async () => {
      const family = await newFamily()
      const me = google()
      await connect((await addMember(family, 'owner')).deviceId, me)
      const proven = await prove(me)
      const finish = () => call('complete_sign_in', proven.secret, proven.completion, 'New phone', null)
      // Both found the sign-in and wait for the family; the second then finds it used.
      const [first, second] = await whileLocked(family, () => Promise.all([finish(), finish()]))
      expect(first.status).toBe('signed_in')
      expect(second).toEqual(first)
    })

    it('gives a device that was revoked since nothing for the secret it kept', async () => {
      const family = await newFamily()
      const owner = await addMember(family, 'owner')
      const me = google()
      await connect(owner.deviceId, me)
      const proven = await prove(me)
      const finish = () => call('complete_sign_in', proven.secret, proven.completion, 'New phone', null)
      const { deviceId } = await finish()
      expect((await finish()).deviceId).toBe(deviceId)
      await call('revoke_monitor_device', owner.deviceId, deviceId, null)
      expect(await call('signed_in_device', proven.secret)).toBeNull()
      await expect(finish()).rejects.toThrow('sign-in not found')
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

    it('takes a proof once, and only in time', async () => {
      const family = await newFamily()
      const [owner, again] = [await addMember(family, 'owner'), await addMember(family, 'caregiver')]
      const me = google()
      const finish = (deviceId: string, proven: { secret: string; completion: string }, confirmed: string | null = null) =>
        call('connect_account', deviceId, proven.secret, proven.completion, confirmed)
      const late = await prove(me, owner.deviceId)
      await pool.query('update account_sign_ins set expires_at = now() where device_secret_hash = $1', [late.secret])
      await expect(finish(owner.deviceId, late)).rejects.toThrow('sign-in not found')
      expect(await accountsOf(me)).toBe(0)

      // Connecting, connecting again, and merging each use it up.
      for (const [deviceId, confirmed, status] of [
        [owner.deviceId, null, 'connected'], [owner.deviceId, null, 'connected'], [again.deviceId, owner.memberId, 'merged']
      ] as const) {
        const proven = await prove(me, deviceId)
        expect((await finish(deviceId, proven, confirmed)).status).toBe(status)
        await expect(finish(deviceId, proven, confirmed)).rejects.toThrow('sign-in not found')
      }
    })

    it('takes one account for one person: no second provider, and not somebody else’s', async () => {
      const family = await newFamily()
      const [owner, other] = [await addMember(family, 'owner'), await addMember(family, 'caregiver')]
      const [mine, theirs] = [google(), google()]
      await connect(owner.deviceId, mine)
      expect(await connect(owner.deviceId, mine)).toEqual({ status: 'connected' })
      await connect(other.deviceId, theirs)
      for (const another of [google(), apple(), theirs]) {
        await expect(connect(owner.deviceId, another)).rejects.toThrow('another account is connected')
      }
      // Not by any other way in either.
      await expect(pool.query(`insert into account_identities (account_id, provider, subject)
        select account_id, 'apple', 'x' from members where id = $1`, [owner.memberId])).rejects.toThrow('one_per_account')
    })

    it('works in two families at the same moment, with an account that is new to both', async () => {
      const [first, second] = [await newFamily(), await newFamily()]
      const [here, there] = [await addMember(first, 'owner'), await addMember(second, 'caregiver')]
      const me = google()
      const [proven, later] = [await prove(me, here.deviceId), await prove(me, there.deviceId)]
      await inOneClient(pool, async client => {
        await client.query('begin')
        await client.query('select connect_account($1, $2, $3)', [here.deviceId, proven.secret, proven.completion])
        const connecting = call('connect_account', there.deviceId, later.secret, later.completion, null)
        connecting.catch(() => undefined)
        await vi.waitFor(async () => expect((await one(`select count(*)::int as count from pg_stat_activity
          where wait_event_type = 'Lock' and query like '%connect_account%'`)).count).toBeGreaterThanOrEqual(1), { timeout: 10_000 })
        await client.query('commit')
        expect(await connecting).toEqual({ status: 'connected' })
      })
      const accounts = [(await member(here.memberId)).account_id, (await member(there.memberId)).account_id]
      expect(accounts[0]).not.toBeNull()
      expect(accounts[1]).toBe(accounts[0])
      expect(await one('select count(*)::int as count from accounts a where not exists (select 1 from members m where m.account_id = a.id)')).toEqual({ count: 0 })
    })
  })

  // M owns the first family and belongs to the second. The intruder has M's
  // phone in the second for a minute, and an account of their own.
  describe('a phone borrowed in one family opens and closes nothing in another', () => {
    const twoFamilies = async () => {
      const [first, second] = [await newFamily(), await newFamily()]
      return { first, second, here: await addMember(first, 'owner', 'M'), there: await addMember(second, 'caregiver', 'M') }
    }

    it('when M was connected in both already', async () => {
      const { here, there } = await twoFamilies()
      const [m, intruder] = [google(), apple()]
      await connect(here.deviceId, m)
      await connect(there.deviceId, m)
      await expect(connect(there.deviceId, intruder)).rejects.toThrow('another account is connected')
      expect(await signIn(intruder)).toEqual({ status: 'no_family' })
      expect(await accountsOf(intruder)).toBe(0)
      expect(await signIn(m)).toMatchObject({ status: 'choose_family' })
    })

    it('when the intruder was first, and M connects afterwards', async () => {
      const { first, second, here, there } = await twoFamilies()
      const [m, intruder] = [apple(), google()]
      await connect(there.deviceId, intruder)
      // M is told, rather than joined to the intruder's account.
      await expect(connect(there.deviceId, m)).rejects.toThrow('another account is connected')
      await connect(here.deviceId, m)
      expect(await signIn(intruder)).toMatchObject({ status: 'signed_in', householdId: second.householdId, role: 'viewer' })
      expect(await signIn(intruder, first.householdId)).toEqual({ status: 'no_family' })
      // M puts it right alone.
      await call('disconnect_account', there.deviceId, there.memberId)
      expect(await connect(there.deviceId, m)).toEqual({ status: 'connected' })
      expect(await signIn(intruder)).toEqual({ status: 'no_family' })
    })

    it('by deleting the account: that takes a fresh sign-in with it, on that phone', async () => {
      const { first, second, here, there } = await twoFamilies()
      const [m, intruder] = [google(), google()]
      await connect(here.deviceId, m)
      await connect(there.deviceId, m)
      // M is signed out in the first family, so the account is their only way back.
      await call('sign_out_device', here.deviceId)
      await expect(call('delete_account', there.deviceId, secret(), secret())).rejects.toThrow('sign-in not found')
      await expect(deleteAccount(there.deviceId, intruder)).rejects.toThrow('another account is connected')
      await expect(deleteAccount(there.deviceId, { provider: 'apple', subject: m.subject })).rejects.toThrow('another account is connected')
      // Proofs of M's that were for something else: another phone, or signing in.
      const elsewhere = await prove(m, (await addMember(second, 'caregiver')).deviceId)
      const signingIn = await prove(m)
      const late = await prove(m, there.deviceId)
      await pool.query('update account_sign_ins set expires_at = now() where device_secret_hash = $1', [late.secret])
      for (const proven of [elsewhere, signingIn, late]) {
        await expect(call('delete_account', there.deviceId, proven.secret, proven.completion)).rejects.toThrow('sign-in not found')
      }
      expect((await member(here.memberId)).removed_at).toBeNull()
      expect(await signIn(m, first.householdId)).toMatchObject({ status: 'signed_in', role: 'owner' })
    })

    it('by any button there: M keeps the first family', async () => {
      for (const button of ['disconnect_account', 'sign_out_device', 'revoke_lost_device', 'revoke_monitor_device', 'remove_member']) {
        const { first, second, here, there } = await twoFamilies()
        const owner = await addMember(second, 'owner')
        const m = google()
        await connect(here.deviceId, m)
        await connect(there.deviceId, m)
        const room = await roomName(first.monitorId)
        if (button === 'disconnect_account') await call(button, there.deviceId, there.memberId)
        else if (button === 'sign_out_device') await call(button, there.deviceId)
        else if (button === 'remove_member') await call(button, owner.deviceId, there.memberId)
        else if (button === 'revoke_monitor_device') await call(button, owner.deviceId, there.deviceId, null)
        else await call(button, owner.deviceId, there.deviceId)
        expect(await member(here.memberId), button).toMatchObject({ role: 'owner', removed_at: null })
        expect((await device(here.deviceId)).revoked_at, button).toBeNull()
        expect(await signIn(m, first.householdId), button).toMatchObject({ status: 'signed_in', role: 'owner' })
        expect(await roomName(first.monitorId), button).toBe(room)
      }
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

    it('revoking a connected person’s last phone ends their access, as the live app promises', async () => {
      const family = await newFamily()
      const owner = await addMember(family, 'owner')
      for (const actor of [owner.deviceId, family.nurseryDeviceId]) {
        const person = await addMember(family, 'caregiver')
        const me = google()
        await connect(person.deviceId, me)
        const room = await roomName(family.monitorId)
        expect((await call('revoke_monitor_device', actor, person.deviceId, null)).previousRooms).toEqual([room])
        expect((await member(person.memberId)).removed_at).not.toBeNull()
        expect(await signIn(me)).toEqual({ status: 'no_family' })
        expect(await accountsOf(me)).toBe(0)
      }
    })

    it('so does revoking the last phone of a babysitter who still has an account', async () => {
      const family = await newFamily()
      const [owner, person] = [await addMember(family, 'owner'), await addMember(family, 'caregiver')]
      const me = google()
      await connect(person.deviceId, me)
      await call('change_member_role', owner.deviceId, person.memberId, 'sitter', new Date(Date.now() + 3600_000).toISOString())
      expect((await member(person.memberId)).account_id).not.toBeNull()
      await expect(call('revoke_device_keep_member', owner.deviceId, person.deviceId)).rejects.toThrow('no account connected')
      expect((await device(person.deviceId)).revoked_at).toBeNull()
      await call('revoke_monitor_device', owner.deviceId, person.deviceId, null)
      expect((await member(person.memberId)).removed_at).not.toBeNull()
      expect(await accountsOf(me)).toBe(0)
    })

    it('keeps the person only through the function that says so', async () => {
      const family = await newFamily()
      const [owner, person, codesOnly] = [await addMember(family, 'owner'), await addMember(family, 'caregiver'), await addMember(family, 'caregiver')]
      const me = google()
      await connect(person.deviceId, me)
      const room = await roomName(family.monitorId)
      expect((await call('revoke_device_keep_member', owner.deviceId, person.deviceId)).previousRooms).toEqual([room])
      expect(await member(person.memberId)).toMatchObject({ removed_at: null })
      expect((await device(person.deviceId)).revoked_at).not.toBeNull()
      expect(await signIn(me)).toMatchObject({ status: 'signed_in', memberName: 'caregiver person' })
      // Without an account there would be no way back, so nothing happens.
      await expect(call('revoke_device_keep_member', owner.deviceId, codesOnly.deviceId)).rejects.toThrow('no account connected')
      expect((await device(codesOnly.deviceId)).revoked_at).toBeNull()

      await expect(call('revoke_device_keep_member', codesOnly.deviceId, owner.deviceId)).rejects.toThrow('not authorized')
      await expect(call('revoke_device_keep_member', owner.deviceId, owner.deviceId)).rejects.toThrow('cannot revoke current device')
      const outside = await addMember(await newFamily(), 'owner')
      await expect(call('revoke_device_keep_member', outside.deviceId, codesOnly.deviceId)).rejects.toThrow('device not found')
    })

    // The intruder had the person's phone for a minute, connected an account of
    // their own, and linked a phone with it.
    it('after a borrowed phone: what each button leaves to the intruder', async () => {
      const borrowed = async () => {
        const family = await newFamily()
        const [owner, person] = [await addMember(family, 'owner'), await addMember(family, 'caregiver')]
        const intruder = google()
        await connect(person.deviceId, intruder)
        return { owner, person, intruder, theirs: (await signIn(intruder)).deviceId as string }
      }
      const active = async (id: string) => (await device(id)).revoked_at === null

      let scene = await borrowed()
      // Revoked or lost, either phone: the account is out too. Another phone it had linked stays the person's, in the list.
      for (const [button, ...rest] of [['revoke_monitor_device', null], ['revoke_lost_device']] as const) for (const lost of ['theirs', 'own'] as const) {
        scene = await borrowed()
        await call(button, scene.owner.deviceId, lost === 'theirs' ? scene.theirs : scene.person.deviceId, ...rest)
        expect(await signIn(scene.intruder)).toEqual({ status: 'no_family' })
        expect(await active(lost === 'theirs' ? scene.person.deviceId : scene.theirs)).toBe(true)
        expect((await device(scene.theirs)).member_id).toBe(scene.person.memberId)
      }

      // Kept on purpose: only then does the account link another.
      scene = await borrowed()
      await call('revoke_device_keep_member', scene.owner.deviceId, scene.theirs)
      expect(await signIn(scene.intruder)).toMatchObject({ status: 'signed_in' })

      // Disconnecting: no further phone.
      scene = await borrowed()
      await call('disconnect_account', scene.person.deviceId, scene.person.memberId)
      expect(await signIn(scene.intruder)).toEqual({ status: 'no_family' })
      expect(await active(scene.theirs)).toBe(true)

      // Removing the person: nothing at all.
      scene = await borrowed()
      await call('remove_member', scene.owner.deviceId, scene.person.memberId)
      expect(await signIn(scene.intruder)).toEqual({ status: 'no_family' })
      expect(await active(scene.theirs)).toBe(false)
    })

    it('a lost phone also disconnects the account, and anybody can say so of their own', async () => {
      const family = await newFamily()
      const [owner, person] = [await addMember(family, 'owner'), await addMember(family, 'caregiver')]
      const me = google()
      await connect(person.deviceId, me)
      const lost = await signIn(me)
      const room = await roomName(family.monitorId)
      expect((await call('revoke_lost_device', person.deviceId, lost.deviceId)).previousRooms).toEqual([room])
      expect((await device(lost.deviceId)).revoked_at).not.toBeNull()
      expect((await device(person.deviceId)).revoked_at).toBeNull()
      expect(await signIn(me)).toEqual({ status: 'no_family' })
      expect(await accountsOf(me)).toBe(0)

      await expect(call('revoke_lost_device', person.deviceId, owner.deviceId)).rejects.toThrow('not authorized')
      await expect(call('revoke_lost_device', person.deviceId, person.deviceId)).rejects.toThrow('cannot revoke current device')
      const outside = await addMember(await newFamily(), 'owner')
      await expect(call('revoke_lost_device', outside.deviceId, person.deviceId)).rejects.toThrow('device not found')
      // Nothing left to come back with.
      await call('revoke_lost_device', owner.deviceId, person.deviceId)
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
      await call('sign_out_device', nowhere.deviceId)
      await prove(me)
      await deleteAccount(here.deviceId, me)
      expect(await accountsOf(me)).toBe(0)
      expect(await one('select count(*)::int as count from account_sign_ins where subject = $1', [me.subject])).toEqual({ count: 0 })
      for (const person of [here, there]) {
        expect((await device(person.deviceId)).revoked_at).toBeNull()
        expect(await member(person.memberId)).toMatchObject({ account_id: null, removed_at: null })
      }
      // Without a device or an account nobody could be that owner again.
      expect((await member(nowhere.memberId)).removed_at).not.toBeNull()
      await expect(deleteAccount(here.deviceId, me)).rejects.toThrow('no account connected')
      await expect(deleteAccount(first.nurseryDeviceId, me)).rejects.toThrow('not authorized')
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

    it('takes the account from somebody who was removed before it, and from nobody else', async () => {
      const shared = pool
      pool = await freshSchema('0004_nursery_claim.sql')
      try {
        const family = await newFamily()
        const [owner, gone] = [await addMember(family, 'owner'), await addMember(family, 'caregiver')]
        for (const person of [owner, gone]) {
          await pool.query('with made as (insert into accounts default values returning id) update members set account_id = made.id from made where members.id = $1', [person.memberId])
        }
        await call('remove_member', owner.deviceId, gone.memberId)
        expect((await member(gone.memberId)).account_id).not.toBeNull()
        await inOneClient(pool, client => migrate(client))
        expect((await member(gone.memberId)).account_id).toBeNull()
        expect((await member(owner.memberId)).account_id).not.toBeNull()
      } finally {
        pool = shared
      }
    })

    it('changes no row and no existing column, comes back out without a trace, and goes in again', async () => {
      const shared = pool
      pool = await freshSchema('0004_nursery_claim.sql')
      try {
        const family = await newFamily()
        const owner = await addMember(family, 'owner')
        const gone = await addMember(family, 'caregiver')
        await addMember(family, 'sitter')
        await call('revoke_monitor_device', owner.deviceId, gone.deviceId, null)
        const twoPhones = await addMember(family, 'caregiver')
        const [second, third] = [await addDevice(family, twoPhones.memberId), await addDevice(family, twoPhones.memberId)]
        const before = { shape: await shape(pool), rows: await rows(pool), counts: await inOneClient(pool, countRows) }

        expect(await inOneClient(pool, client => migrate(client))).toEqual([MIGRATION])
        expect(await rows(pool)).toEqual(before.rows)
        expect(compareCounts(before.counts, await inOneClient(pool, countRows))).toEqual([])
        expect((await inOneClient(pool, runChecks)).failures).toEqual([])
        // Of the functions there were, two are replaced.
        const functions = new Set((await shape(pool)).functions.map(item => item.body))
        expect(before.shape.functions.filter(item => !functions.has(item.body)).map(item => /FUNCTION (\w+)/.exec(item.body)?.[1])).toEqual(['retire_family_member', 'revoke_monitor_device'])
        const columns = (await shape(pool)).columns
        expect(columns.filter(column => column.table_name !== 'account_sign_ins')).toEqual(before.shape.columns)

        // The same call by the handlers that are live now, for somebody without an account.
        const eventsBefore = (await events(family)).length
        await call('revoke_monitor_device', owner.deviceId, second, null)
        expect((await events(family)).slice(eventsBefore)).toEqual(['device_revoked'])
        expect((await member(twoPhones.memberId)).removed_at).toBeNull()
        expect((await device(third)).revoked_at).toBeNull()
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
