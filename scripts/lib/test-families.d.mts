import type { SqlClient } from './migrations.mjs'
import type { DeviceCredential } from '../../types/monitor'
export const NOBODY: string
export const FAMILIES: { id: string; name: string }[]
export function devicesFor(pepper: string): Record<string, { credential: DeviceCredential; rooms: string[] }>
export function inviteFor(pepper: string): { token: string; code: string }
export function fill(client: SqlClient, pepper: string): Promise<void>
