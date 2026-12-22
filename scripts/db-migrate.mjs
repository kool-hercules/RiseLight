// Applies db/migrations/*.sql in order, once each, to the monitor database.
//
//   DATABASE_URL=postgres://... npm run db:migrate
//
// Use the Neon connection string (Neon console > Connect). Safe to re-run.
// Before a schema change reaches production, rehearse it on a Neon branch:
// see scripts/verify-family-access.mjs.
import pg from 'pg'
import { migrate } from './lib/migrations.mjs'

const url = process.env.DATABASE_URL
if (!url) {
  console.error('Set DATABASE_URL first.')
  process.exit(1)
}

const client = new pg.Client({ connectionString: url })
await client.connect()
try {
  for (const file of await migrate(client)) console.log(`applied ${file}`)
  console.log('Database is up to date.')
} finally {
  await client.end()
}
