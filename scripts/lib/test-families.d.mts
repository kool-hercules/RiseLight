import type { SqlClient } from './migrations.mjs'
import type { DeviceCredential } from '../../types/monitor'
export const NOBODY: string
export const FAMILIES: { id: string; name: string }[]
export function devicesFor(key: string): Record<string, { credential: DeviceCredential; rooms: string[] }>
export function inviteFor(key: string): { token: string; code: string }
export function fill(client: SqlClient, pepper: string, key: string): Promise<void>
