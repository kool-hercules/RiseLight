// Runs db/migrations/0002_family_access.sql against a copy of today's schema
// seeded through 0001's own functions (the states production can really be
// in), then checks that nothing was lost and every invariant holds. Also
// checks that a bad state aborts the whole migration, and that SQL from
// handlers deployed before the migration still works after it.
// Runs only when MONITOR_TEST_DATABASE_URL points at a disposable database.
import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { migrate } from '../scripts/lib/migrations.mjs'
import { compareCounts, countRows, runChecks } from '../scripts/lib/family-access-checks.mjs'

const url = process.env.MONITOR_TEST_DATABASE_URL
// Postgres on a busy CI machine: a test can take longer than the usual 5 seconds.
vi.setConfig({ testTimeout: 20_000 })
const schemas: string[] = []
const clients: pg.Client[] = []

const freshSchema = async (): Promise<pg.Client> => {
  const schema = `family_migration_${randomUUID().replace(/-/g, '')}`
  schemas.push(schema)
  const admin = new pg.Client({ connectionString: url })
  await admin.connect()
  await admin.query(`create schema ${schema}`)
  await admin.end()
  const client = new pg.Client({ connectionString: url, options: `-c search_path=${schema}` })
  await client.connect()
  clients.push(client)
  await migrate(client, { through: '0001_live_monitor.sql' })
  return client
}

const one = async <T = Record<string, unknown>>(client: pg.Client, sql: string, params: unknown[] = []): Promise<T> =>
  (await client.query(sql, params)).rows[0] as T

/** Builds families with 0001's SQL and functions only. */
const legacySeeder = (client: pg.Client) => {
  const hash = () => randomUUID() + randomUUID()

  const family = async () => {
    const household = await one<{ id: string }>(client, 'insert into households default values returning id')
    const monitor = await one<{ id: string }>(client,
      `insert into monitors (household_id, room_name) values ($1, $2) returning id`, [household.id, `monitor-${randomUUID()}`])
    const nursery = await one<{ id: string }>(client,
      `insert into devices (household_id, monitor_id, display_name, role, credential_hash)
       values ($1, $2, 'Nursery device', 'monitor', $3) returning id`, [household.id, monitor.id, hash()])
    return { householdId: household.id, monitorId: monitor.id, nurseryDeviceId: nursery.id }
  }

  const invite = async (f: { householdId: string; monitorId: string }, byDeviceId: string, consumed = true) => (await one<{ id: string }>(client,
    `insert into pairing_invites (household_id, monitor_id, created_by_device_id, invite_hash, expires_at, consumed_at)
     values ($1, $2, $3, $4, now() + interval '5 minutes', case when $5 then now() end) returning id`,
    [f.householdId, f.monitorId, byDeviceId, hash(), consumed])).id

  const request = async (f: { householdId: string; monitorId: string }, byDeviceId: string, name: string, createdAt = 'now()') => {
    const inviteId = await invite(f, byDeviceId)
    return (await one<{ id: string }>(client,
      `insert into pairing_requests (invite_id, household_id, monitor_id, display_name, requested_credential_hash, fingerprint, created_at)
       values ($1, $2, $3, $4, $5, '123 456', ${createdAt}) returning id`,
      [inviteId, f.householdId, f.monitorId, name, hash()])).id
  }

  const decide = async (requestId: string, approverId: string, decision: 'approve' | 'reject' = 'approve') =>
    (await one<{ result: { deviceId?: string; role?: string } }>(client,
      'select decide_monitor_pairing($1, $2, $3, 2, 1800) as result', [requestId, approverId, decision])).result

  const pair = async (f: { householdId: string; monitorId: string; nurseryDeviceId: string }, name: string, approverId = f.nurseryDeviceId) => {
    const result = await decide(await request(f, approverId, name), approverId)
    return result.deviceId!
  }

  const revoke = (actorId: string, targetId: string) =>
    client.query('select revoke_monitor_device($1, $2, $3)', [actorId, targetId, `monitor-${randomUUID()}`])

  return { family, invite, request, decide, pair, revoke }
}

const memberOf = (client: pg.Client, deviceId: string) => one<{
  id: string; role: string; access_role: string; removed_at: Date | null; account_id: string | null
}>(client,
  `select m.id, m.role::text as role, m.access_role::text as access_role, m.removed_at, m.account_id
     from members m join devices d on d.member_id = m.id where d.id = $1`, [deviceId])

describe.skipIf(!url)('0002 family access migration', () => {
  afterAll(async () => {
    await Promise.all(clients.map(client => client.end()))
    const admin = new pg.Client({ connectionString: url })
    await admin.connect()
    for (const schema of schemas) await admin.query(`drop schema ${schema} cascade`)
    await admin.end()
  })

  it('maps every existing family losslessly, with one owner at most', async () => {
    const client = await freshSchema()
    const seed = legacySeeder(client)

    // A typical family: owner, a viewer the owner approved from their own
    // invite, a pending and a rejected request, an expired unused invite.
    const active = await seed.family()
    const owner = await seed.pair(active, 'Parent iPhone')
    const viewerRequest = await seed.request(active, owner, 'Grandma iPad')
    const viewer = (await seed.decide(viewerRequest, owner)).deviceId!
    const pendingRequest = await seed.request(active, active.nurseryDeviceId, 'Waiting phone')
    await seed.decide(await seed.request(active, active.nurseryDeviceId, 'Stranger'), active.nurseryDeviceId, 'reject')
    await client.query(`update pairing_invites set expires_at = now() - interval '1 hour', consumed_at = null
                         where id = $1`, [await seed.invite(active, active.nurseryDeviceId, false)])

    // The owner's phone was lost: revoked, then a new phone became owner (0001
    // never removed members, so two owner members exist here). A viewer was
    // also revoked.
    const replaced = await seed.family()
    const lost = await seed.pair(replaced, 'Lost phone')
    await seed.revoke(replaced.nurseryDeviceId, lost)
    const newOwner = await seed.pair(replaced, 'New phone')
    const oldViewer = await seed.pair(replaced, 'Old iPad')
    await seed.revoke(newOwner, oldViewer)

    // A nursery nobody paired with, and a family whose owner was revoked
    // with a viewer still active.
    const lonely = await seed.family()
    const ownerless = await seed.family()
    const goneOwner = await seed.pair(ownerless, 'Gone phone')
    const keptViewer = await seed.pair(ownerless, 'Kept phone')
    await seed.revoke(ownerless.nurseryDeviceId, goneOwner)

    // The unused 0001 identity scaffold, a request older than its 30 minutes,
    // and a rate-limit row.
    const identified = await seed.family()
    const signedIn = await seed.pair(identified, 'Signed-in phone')
    await client.query(`update members set identity_provider = 'google', identity_subject = 'google-sub-1'
                         where id = (select member_id from devices where id = $1)`, [signedIn])
    const staleRequest = await seed.request(identified, identified.nurseryDeviceId, 'Slow phone', "now() - interval '45 minutes'")
    await client.query("select consume_monitor_rate_limit('redeem:10.0.0.1', 300, 12)")

    const before = await countRows(client)
    expect(before).toEqual(expect.objectContaining({ households: 5, monitors: 5, members: 8, devices: 13 }))

    expect(await migrate(client, { through: '0002_family_access.sql' })).toEqual(['0002_family_access.sql'])

    expect(compareCounts(before, await countRows(client))).toEqual([])
    const { failures, notes } = await runChecks(client)
    expect(failures).toEqual([])
    expect(notes['families with active members but no owner']).toBe(1)

    const owners = await client.query(
      `select household_id, count(*)::int as count from members
        where access_role = 'owner' and removed_at is null group by 1`)
    expect(owners.rows.every(row => row.count === 1)).toBe(true)
    expect(owners.rows).toHaveLength(3)

    // Roles: owner stays owner, viewer becomes caregiver; devices get kinds.
    expect(await memberOf(client, owner)).toEqual(expect.objectContaining({ access_role: 'owner', role: 'owner', removed_at: null }))
    expect(await memberOf(client, viewer)).toEqual(expect.objectContaining({ access_role: 'caregiver', role: 'viewer', removed_at: null }))
    const kinds = await client.query(`select kind::text as kind, count(*)::int as count from devices group by 1 order by 1`)
    expect(kinds.rows).toEqual([{ kind: 'member', count: 8 }, { kind: 'nursery', count: 5 }])

    // Members whose every device was revoked are removed, at that moment.
    const lostMember = await memberOf(client, lost)
    const lostDevice = await one<{ revoked_at: Date }>(client, 'select revoked_at from devices where id = $1', [lost])
    expect(lostMember.access_role).toBe('owner')
    expect(lostMember.removed_at).toEqual(lostDevice.revoked_at)
    expect((await memberOf(client, newOwner)).removed_at).toBeNull()
    expect((await memberOf(client, oldViewer)).removed_at).not.toBeNull()
    expect((await memberOf(client, goneOwner)).removed_at).not.toBeNull()
    expect(await memberOf(client, keptViewer)).toEqual(expect.objectContaining({ access_role: 'caregiver', removed_at: null }))

    // Invites and requests.
    const fromOwner = await one(client, 'select purpose::text as purpose, created_by_member_id from pairing_invites where id = (select invite_id from pairing_requests where id = $1)', [viewerRequest])
    expect(fromOwner).toEqual({ purpose: 'nursery_pairing', created_by_member_id: (await memberOf(client, owner)).id })
    const approved = await one(client, 'select created_member_id, purpose::text as purpose, device_kind::text as device_kind from pairing_requests where id = $1', [viewerRequest])
    expect(approved).toEqual({ created_member_id: (await memberOf(client, viewer)).id, purpose: 'nursery_pairing', device_kind: 'member' })
    const lifetimes = await client.query(
      `select id, extract(epoch from expires_at - created_at)::int as seconds, expires_at > now() as live
         from pairing_requests where id = any($1)`, [[pendingRequest, staleRequest]])
    expect(lifetimes.rows.every(row => row.seconds === 1800)).toBe(true)
    expect(Object.fromEntries(lifetimes.rows.map(row => [row.id, row.live]))).toEqual({ [pendingRequest]: true, [staleRequest]: false })

    // The legacy identity now lives in accounts, and the legacy columns stay.
    const identity = await one(client,
      `select i.provider, i.subject, m.identity_provider from members m
         join account_identities i on i.account_id = m.account_id
        where m.id = $1`, [(await memberOf(client, signedIn)).id])
    expect(identity).toEqual({ provider: 'google', subject: 'google-sub-1', identity_provider: 'google' })

    // Families get the default name; nothing is deleted or scoped.
    expect((await one(client, `select count(*)::int as count from households where display_name = 'Our family' and deleted_at is null`)).count).toBe(5)
    expect((await one(client, 'select count(*)::int as count from member_nurseries')).count).toBe(0)

    // Today's rule still holds on migrated data: with no active owner, the
    // next device the nursery approves becomes owner.
    const next = await seed.pair(ownerless, 'Next phone')
    expect(await memberOf(client, next)).toEqual(expect.objectContaining({ access_role: 'owner', role: 'owner' }))
    expect((await one(client, 'select role::text as role from devices where id = $1', [next])).role).toBe('owner')
    // And the lonely nursery is untouched.
    expect((await one(client, 'select count(*)::int as count from devices where household_id = $1', [lonely.householdId])).count).toBe(1)

    // The new revoke_device may leave a pre-0002 member with no phone on
    // purpose; the post-deploy check must not call that a failure.
    await client.query('select revoke_device($1, $2)', [ownerless.nurseryDeviceId, keptViewer])
    expect((await memberOf(client, keptViewer)).removed_at).toBeNull()
    // Nor count a member the nursery removes after 0002 as a backfill removal.
    const backfilled = notes['members removed by the backfill']
    await seed.revoke(identified.nurseryDeviceId, signedIn)
    const after = await runChecks(client)
    expect(after.failures).toEqual([])
    expect(after.notes['members removed by the backfill']).toBe(backfilled)
  })

  it('aborts the whole migration when a family would end up with two owners', async () => {
    const client = await freshSchema()
    const seed = legacySeeder(client)
    const f = await seed.family()
    await seed.pair(f, 'First phone')
    const second = await seed.pair(f, 'Second phone')
    // Only reachable by hand-editing today, but the migration must not guess.
    await client.query(`update members set role = 'owner' where id = (select member_id from devices where id = $1)`, [second])
    const before = await countRows(client)

    await expect(migrate(client)).rejects.toThrow(`households with more than one active owner: ${f.householdId}`)

    expect((await client.query(`select name from schema_migrations order by name`)).rows).toEqual([{ name: '0001_live_monitor.sql' }])
    const columns = await client.query(
      `select 1 from information_schema.columns where table_schema = current_schema() and table_name = 'members' and column_name = 'access_role'`)
    expect(columns.rows).toHaveLength(0)
    expect(await countRows(client)).toEqual(before)
  })

  it('keeps SQL from handlers deployed before the migration working', async () => {
    const client = await freshSchema()
    await migrate(client)
    const hash = () => randomUUID() + randomUUID()

    // monitor-bootstrap.ts as of 0001: no kind given.
    const created = await one<{ device_id: string; monitor_id: string; household_id: string }>(client,
      `with household as (
         insert into households default values returning id
       ), monitor as (
         insert into monitors (household_id, room_name, display_name)
         select id, $1, $2 from household
         returning id, household_id, display_name
       ), device as (
         insert into devices (household_id, monitor_id, display_name, role, credential_hash)
         select household_id, id, $3, 'monitor', $4 from monitor
         returning id
       )
       select device.id as device_id, monitor.id as monitor_id, monitor.household_id, monitor.display_name
         from device, monitor`,
      [`monitor-${randomUUID()}`, 'Nursery', 'Nursery device', hash()])
    expect((await one(client, 'select kind::text as kind from devices where id = $1', [created.device_id])).kind).toBe('nursery')

    // pairing-invites.ts and pairing-redeem.ts as of 0001: no purpose or expiry given.
    const inviteHash = hash()
    await client.query(
      `with retired as (
         update pairing_invites set expires_at = now()
          where household_id = $1 and consumed_at is null and expires_at > now()
       )
       insert into pairing_invites (household_id, monitor_id, created_by_device_id, invite_hash, expires_at)
       values ($1, $2, $3, $4, $5)`,
      [created.household_id, created.monitor_id, created.device_id, inviteHash, new Date(Date.now() + 300_000).toISOString()])
    const credential = hash()
    const request = await one<{ id: string }>(client,
      `with invite as (
         update pairing_invites set consumed_at = now()
          where invite_hash = $1 and consumed_at is null and expires_at > now()
          returning id, household_id, monitor_id
       )
       insert into pairing_requests (id, invite_id, household_id, monitor_id, display_name, requested_credential_hash, fingerprint)
       select $2, id, household_id, monitor_id, $3, $4, $5 from invite
       returning id`,
      [inviteHash, randomUUID(), 'Old bundle phone', credential, '111 222'])
    expect(await one(client, `select purpose::text as purpose, extract(epoch from expires_at - created_at)::int as seconds
                                from pairing_requests where id = $1`, [request.id]))
      .toEqual({ purpose: 'nursery_pairing', seconds: 1800 })

    // pairing-requests.ts and family-devices.ts as of 0001: the legacy
    // functions with their old arguments, and the old list queries.
    const decided = await one<{ result: { status: string; deviceId: string; role: string } }>(client,
      'select decide_monitor_pairing($1, $2, $3, $4, $5) as result', [request.id, created.device_id, 'approve', 2, 1800])
    expect(decided.result).toEqual(expect.objectContaining({ status: 'approved', role: 'owner' }))
    const listed = await client.query(
      `select id, display_name, role::text as role, last_seen_at, revoked_at
         from devices
        where household_id = $1 and role <> 'monitor' and revoked_at is null
        order by created_at`, [created.household_id])
    expect(listed.rows).toEqual([expect.objectContaining({ id: decided.result.deviceId, role: 'owner' })])

    // _lib/server.ts authenticate() as of 0001.
    const authed = await one(client,
      `update devices d set last_seen_at = now()
         from monitors m
        where d.id = $1 and d.credential_hash = $2 and d.revoked_at is null and m.id = d.monitor_id
        returning d.id, d.household_id, d.monitor_id, d.member_id, d.display_name, d.role::text as role, m.room_name`,
      [decided.result.deviceId, credential])
    expect(authed).toEqual(expect.objectContaining({ role: 'owner' }))

    const revoked = await one<{ result: { previousRoom: string } }>(client,
      'select revoke_monitor_device($1, $2, $3) as result', [created.device_id, decided.result.deviceId, `monitor-${randomUUID()}`])
    expect(revoked.result.previousRoom).toMatch(/^monitor-/)
    expect((await one(client, 'select removed_at is not null as removed from members where id = (select member_id from devices where id = $1)',
      [decided.result.deviceId])).removed).toBe(true)
  })
})
