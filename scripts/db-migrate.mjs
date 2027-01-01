// Applies db/migrations/*.sql in order, once each, to the monitor database.
//
//   DATABASE_URL=postgres://... npm run db:migrate
//
// Use the Neon connection string (Neon console > Connect). Safe to re-run.
// Before a schema change reaches production, rehearse it on a Neon branch:
// see scripts/verify-family-access.mjs.
//
// `npm run db:migrate -- --back <file>` takes the newest one back, if it has a
// file in db/rollback.
import pg from 'pg'
import { migrate, rollBack } from './lib/migrations.mjs'

const url = process.env.DATABASE_URL
if (!url) {
  console.error('Set DATABASE_URL first.')
  process.exit(1)
}

const [option, file] = process.argv.slice(2)
if (option !== undefined && (option !== '--back' || !file)) {
  console.error('Usage: npm run db:migrate [-- --back <file>]')
  process.exit(1)
}

const client = new pg.Client({ connectionString: url })
await client.connect()
try {
  if (file) {
    await rollBack(client, file)
    console.log(`took back ${file}`)
  } else {
    for (const applied of await migrate(client)) console.log(`applied ${applied}`)
    console.log('Database is up to date.')
  }
} finally {
  await client.end()
}
