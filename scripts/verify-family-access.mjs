// Verifies db/migrations/0002_family_access.sql against a copy of real data.
// Run it on a Neon BRANCH of production, never on production itself.
//
//   # Before migrating: apply 0002 inside a transaction, check, roll back.
//   DATABASE_URL=<branch url> node scripts/verify-family-access.mjs --rehearse
//
//   # After `npm run db:migrate` on the branch: check the invariants.
//   DATABASE_URL=<branch url> node scripts/verify-family-access.mjs --check
//
// Both modes run in one transaction that is always rolled back, so neither
// changes anything (not even creating schema_migrations). --rehearse's ALTER
// TABLEs hold exclusive locks until then, which is why it belongs on a branch.
// Exit code 0 means every row count matched and every invariant held.
import pg from 'pg'
import { ensureMigrationsTable, migrationSql } from './lib/migrations.mjs'
import { compareCounts, countRows, runChecks } from './lib/family-access-checks.mjs'

const MIGRATION = '0002_family_access.sql'
const mode = process.argv[2]
const url = process.env.DATABASE_URL
if (!url || !['--rehearse', '--check'].includes(mode)) {
  console.error('Usage: DATABASE_URL=<neon branch url> node scripts/verify-family-access.mjs --rehearse|--check')
  process.exit(2)
}

const report = ({ failures, notes }, mismatched = []) => {
  for (const { table, before, after } of mismatched) console.log(`FAIL row count ${table}: ${before} before, ${after} after`)
  for (const { name, rows } of failures) console.log(`FAIL ${name}: ${JSON.stringify(rows)}`)
  for (const [name, count] of Object.entries(notes)) console.log(`note ${name}: ${count}`)
  const ok = failures.length === 0 && mismatched.length === 0
  console.log(ok ? 'PASS' : 'FAILED')
  return ok
}

const client = new pg.Client({ connectionString: url })
await client.connect()
let ok = false
try {
  await client.query('begin')
  try {
    await ensureMigrationsTable(client)
    const applied = (await client.query('select 1 from schema_migrations where name = $1', [MIGRATION])).rows.length > 0
    if (mode === '--check') {
      if (!applied) throw new Error(`${MIGRATION} is not applied; use --rehearse`)
      ok = report(await runChecks(client))
    } else {
      if (applied) throw new Error(`${MIGRATION} is already applied; use --check`)
      const before = await countRows(client)
      console.log('rows before:', JSON.stringify(before))
      await client.query(migrationSql(MIGRATION))
      await client.query('insert into schema_migrations (name) values ($1)', [MIGRATION])
      const after = await countRows(client)
      ok = report(await runChecks(client), compareCounts(before, after))
    }
  } finally {
    await client.query('rollback')
    console.log('rolled back; nothing was changed')
  }
} finally {
  await client.end()
}
process.exit(ok ? 0 : 1)
