// Shared by scripts/db-migrate.mjs, scripts/verify-family-access.mjs and the
// database tests, so tests apply migrations exactly the way production does:
// each file in its own transaction, recorded in schema_migrations.
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const MIGRATIONS_DIRECTORY = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'db', 'migrations')

/** Migration file names in the order they apply. */
export const migrationFiles = () => readdirSync(MIGRATIONS_DIRECTORY).filter(file => file.endsWith('.sql')).sort()

export const migrationSql = file => readFileSync(join(MIGRATIONS_DIRECTORY, file), 'utf8')

export const ensureMigrationsTable = async client => {
  await client.query('create table if not exists schema_migrations (name text primary key, applied_at timestamptz not null default now())')
}

/** Applies one file in its own transaction; a failure leaves nothing behind. */
export const applyMigration = async (client, file) => {
  await client.query('begin')
  try {
    await client.query(migrationSql(file))
    await client.query('insert into schema_migrations (name) values ($1)', [file])
    await client.query('commit')
  } catch (error) {
    await client.query('rollback')
    throw error
  }
}

/**
 * Applies every pending migration, optionally stopping after `through`
 * (inclusive). Returns the files it applied.
 */
export const migrate = async (client, { through } = {}) => {
  await ensureMigrationsTable(client)
  const applied = new Set((await client.query('select name from schema_migrations')).rows.map(row => row.name))
  const done = []
  for (const file of migrationFiles()) {
    if (through && file > through) break
    if (applied.has(file)) continue
    await applyMigration(client, file)
    done.push(file)
  }
  return done
}

/** Takes the newest applied migration back with its file in db/rollback, in one transaction. */
export const rollBack = async (client, file) => {
  await client.query('begin')
  try {
    const { rows } = await client.query('select name from schema_migrations order by name desc limit 1')
    if (rows[0]?.name !== file) throw new Error(`${file} is not the newest applied migration`)
    await client.query(readFileSync(join(MIGRATIONS_DIRECTORY, '..', 'rollback', file), 'utf8'))
    await client.query('delete from schema_migrations where name = $1', [file])
    await client.query('commit')
  } catch (error) {
    await client.query('rollback')
    throw error
  }
}
