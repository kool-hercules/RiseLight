// Invariants that must hold after db/migrations/0002_family_access.sql.
// Used by scripts/verify-family-access.mjs (on a Neon branch before deploy)
// and by tests/familyAccessMigration.test.ts (on a seeded local copy).

/** Tables whose row counts the migration must not change. */
export const COUNTED_TABLES = [
  'households',
  'monitors',
  'members',
  'devices',
  'pairing_invites',
  'pairing_requests',
  'api_rate_limits'
]

export const countRows = async client => {
  const counts = {}
  for (const table of COUNTED_TABLES) {
    counts[table] = (await client.query(`select count(*)::int as count from ${table}`)).rows[0].count
  }
  return counts
}

/** Each query returns the offending rows; every one must return none. */
export const INVARIANTS = {
  'every device has a kind': 'select id from devices where kind is null',
  'every member has an access role': 'select id from members where access_role is null',
  'member devices belong to a member': "select id from devices where kind = 'member' and member_id is null",
  'device kind matches the legacy role': "select id from devices where (kind = 'nursery') <> (role = 'monitor')",
  'member legacy role matches the access role': 'select id from members where role <> legacy_member_role(access_role)',
  'member device legacy role matches its member':
    "select d.id from devices d join members m on m.id = d.member_id where d.kind = 'member' and d.role <> legacy_member_role(m.access_role)",
  'at most one active owner per family':
    "select household_id from members where access_role = 'owner' and removed_at is null group by household_id having count(*) > 1",
  'at most one active nursery device per nursery':
    "select monitor_id from devices where kind = 'nursery' and revoked_at is null group by monitor_id having count(*) > 1",
  'no active device of a removed member':
    'select d.id from devices d join members m on m.id = d.member_id where d.revoked_at is null and m.removed_at is not null',
  // Holds right after the migration. Later, revoke_device may leave a member
  // with no phone on purpose, so a member who lost a device after 0002 is not
  // counted.
  'no active member without an active device (0001 families only)':
    `with migrated as (select applied_at from schema_migrations where name = '0002_family_access.sql')
     select m.id from members m where m.removed_at is null and m.created_at < (select applied_at from migrated)
       and not exists (select 1 from devices d where d.member_id = m.id and d.revoked_at is null)
       and not exists (select 1 from devices d where d.member_id = m.id and d.revoked_at >= (select applied_at from migrated))`,
  'every join request has an expiry': 'select id from pairing_requests where expires_at is null',
  'approved requests point at their member':
    "select r.id from pairing_requests r join devices d on d.id = r.approved_device_id where r.status = 'approved' and r.created_member_id is distinct from d.member_id",
  'legacy identities moved to accounts':
    'select id from members where identity_provider is not null and identity_subject is not null and account_id is null',
  'member-created invites record their member':
    'select i.id from pairing_invites i join devices d on d.id = i.created_by_device_id where d.member_id is not null and i.created_by_member_id is distinct from d.member_id'
}

/** Worth knowing, not a failure. */
export const NOTES = {
  // Possible today: the owner's phone was revoked and nobody new was paired,
  // so the remaining phones are viewers. The family-management phase needs a
  // way to promote one (the nursery device can still approve a new owner).
  'families with active members but no owner':
    `select h.id from households h
      where exists (select 1 from members m where m.household_id = h.id and m.removed_at is null)
        and not exists (select 1 from members m where m.household_id = h.id and m.removed_at is null and m.access_role = 'owner')`,
  // Removals by the nursery or by expire_sitters after 0002 have the same
  // shape, so only count those from before the migration.
  'members removed by the backfill':
    `select id from members where removed_at is not null and removed_by_member_id is null
        and removed_at <= (select applied_at from schema_migrations where name = '0002_family_access.sql')`
}

export const runChecks = async client => {
  const failures = []
  for (const [name, sql] of Object.entries(INVARIANTS)) {
    const { rows } = await client.query(sql)
    if (rows.length) failures.push({ name, rows: rows.slice(0, 20) })
  }
  const notes = {}
  for (const [name, sql] of Object.entries(NOTES)) notes[name] = (await client.query(sql)).rows.length
  return { failures, notes }
}

export const compareCounts = (before, after) => COUNTED_TABLES
  .filter(table => before[table] !== after[table])
  .map(table => ({ table, before: before[table], after: after[table] }))
