export interface SqlClient {
  query: (text: string, params?: unknown[]) => Promise<{ rows: any[] }>
}
export const MIGRATIONS_DIRECTORY: string
export function migrationFiles(): string[]
export function migrationSql(file: string): string
export function ensureMigrationsTable(client: SqlClient): Promise<void>
export function applyMigration(client: SqlClient, file: string): Promise<void>
export function migrate(client: SqlClient, options?: { through?: string }): Promise<string[]>
export function rollBack(client: SqlClient, file: string): Promise<void>
