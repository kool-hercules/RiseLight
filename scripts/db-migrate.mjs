// Applies db/migrations/*.sql in order, once each, to the monitor database.
//
//   DATABASE_URL=postgres://... npm run db:migrate
//
// Use the Neon connection string (Neon console > Connect). Safe to re-run.
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import pg from 'pg'

const url = process.env.DATABASE_URL
if (!url) {
  console.error('Set DATABASE_URL first.')
  process.exit(1)
}

const directory = join(dirname(fileURLToPath(import.meta.url)), '..', 'db', 'migrations')
const files = readdirSync(directory).filter(file => file.endsWith('.sql')).sort()
const client = new pg.Client({ connectionString: url })
await client.connect()
try {
  await client.query('create table if not exists schema_migrations (name text primary key, applied_at timestamptz not null default now())')
  const applied = new Set((await client.query('select name from schema_migrations')).rows.map(row => row.name))
  for (const file of files) {
    if (applied.has(file)) continue
    await client.query('begin')
    try {
      await client.query(readFileSync(join(directory, file), 'utf8'))
      await client.query('insert into schema_migrations (name) values ($1)', [file])
      await client.query('commit')
      console.log(`applied ${file}`)
    } catch (error) {
      await client.query('rollback')
      throw error
    }
  }
  console.log('Database is up to date.')
} finally {
  await client.end()
}
