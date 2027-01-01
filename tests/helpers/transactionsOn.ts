import type pg from 'pg'
import type { Transaction } from '../../netlify/functions/_lib/db'

/** What db.ts does on Neon, for useQueryForTests. `each` is told of every statement. */
export const transactionsOn = (pool: pg.Pool, each: (text: string) => void = () => undefined): Transaction => async statements => {
  const client = await pool.connect()
  try {
    await client.query('begin')
    const results = []
    for (const [text, params] of statements) {
      each(text)
      results.push((await client.query(text, params)).rows)
    }
    await client.query('commit')
    return results
  } catch (error) {
    await client.query('rollback')
    throw error
  } finally {
    client.release()
  }
}
