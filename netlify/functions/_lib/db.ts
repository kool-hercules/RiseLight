import { neon } from '@neondatabase/serverless'

// One SQL statement in, rows out. Every atomic multi-row write is a single
// statement or a plpgsql function (see db/migrations), so nothing here needs
// an interactive transaction.
export type Query = <Row = Record<string, unknown>>(text: string, params?: unknown[]) => Promise<Row[]>

let override: Query | null = null
let production: Query | null = null

export const query: Query = async <Row>(text: string, params: unknown[] = []) => {
  if (override) return override<Row>(text, params)
  if (!production) {
    // Neon's HTTP driver: stateless, no connection to hold open between
    // function invocations.
    const url = process.env.DATABASE_URL
    if (!url) throw new Error('Missing DATABASE_URL')
    const sql = neon(url)
    production = async <R>(statement: string, values: unknown[] = []) => await sql.query(statement, values) as R[]
  }
  return production<Row>(text, params)
}

/** Tests point the functions at a real local Postgres through this seam. */
export const useQueryForTests = (implementation: Query | null): void => {
  override = implementation
}
