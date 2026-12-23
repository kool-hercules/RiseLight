import type { SqlClient } from './migrations.mjs'
export const COUNTED_TABLES: string[]
export const INVARIANTS: Record<string, string>
export const NOTES: Record<string, string>
export function countRows(client: SqlClient): Promise<Record<string, number>>
export function runChecks(client: SqlClient): Promise<{
  failures: { name: string; rows: unknown[] }[]
  notes: Record<string, number>
}>
export function compareCounts(
  before: Record<string, number>,
  after: Record<string, number>
): { table: string; before: number; after: number }[]
