import { neon } from '@neondatabase/serverless'
import { refuseWrongSettings } from './settingsGuard'

// One SQL statement in, rows out. Every atomic multi-row write is a single
// statement or a plpgsql function (see db/migrations), so nothing here needs
// an interactive transaction. transaction() is for a write that must see what
// happened while it waited for a lock: each statement in it looks afresh.
export type Query = <Row = Record<string, unknown>>(text: string, params?: unknown[]) => Promise<Row[]>

export type Statement = [text: string, params: unknown[]]
/** All or nothing, in order. Rows of each statement. */
export type Transaction = (statements: Statement[]) => Promise<Record<string, unknown>[][]>

let override: Query | null = null
let overrideTransaction: Transaction | null = null
let production: Query | null = null

const connect = () => {
  // For whatever gets here without http.ts: the scheduled function, and a local run.
  refuseWrongSettings(null)
  // Neon's HTTP driver: stateless, no connection to hold open between
  // function invocations.
  const url = process.env.DATABASE_URL
  if (!url) throw new Error('Missing DATABASE_URL')
  return neon(url)
}

export const query: Query = async <Row>(text: string, params: unknown[] = []) => {
  if (override) return override<Row>(text, params)
  if (!production) {
    const sql = connect()
    production = async <R>(statement: string, values: unknown[] = []) => await sql.query(statement, values) as R[]
  }
  return production<Row>(text, params)
}

export const transaction: Transaction = async statements => {
  if (override) {
    if (!overrideTransaction) throw new Error('This test gave no transaction()')
    return overrideTransaction(statements)
  }
  const sql = connect()
  return await sql.transaction(
    statements.map(([text, params]) => sql.query(text, params)), { isolationLevel: 'ReadCommitted' }
  ) as Record<string, unknown>[][]
}

/** Tests point the functions at a real local Postgres through this seam. */
export const useQueryForTests = (implementation: Query | null, implementationTransaction: Transaction | null = null): void => {
  override = implementation
  overrideTransaction = implementationTransaction
}
