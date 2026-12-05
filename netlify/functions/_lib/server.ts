import { createHmac, randomBytes } from 'node:crypto'
import { RoomServiceClient } from 'livekit-server-sdk'
import { HttpError } from './http'
import { query } from './db'
import type { MonitorDeviceRole } from '../../../types/monitor'

export interface DeviceRecord {
  id: string
  household_id: string
  monitor_id: string
  member_id: string | null
  display_name: string
  role: MonitorDeviceRole
  room_name: string
}

export const MAXIMUM_VIEWERS = 2
export const PAIRING_REQUEST_LIFETIME_SECONDS = 30 * 60

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const SECRET = /^[A-Za-z0-9_-]{40,64}$/

export const isUuid = (value: unknown): value is string => typeof value === 'string' && UUID.test(value)
export const isSecret = (value: unknown): value is string => typeof value === 'string' && SECRET.test(value)

const required = (name: string): string => {
  const value = process.env[name]
  if (!value) throw new Error(`Missing ${name}`)
  return value
}

export const liveKitConfig = () => ({
  url: required('LIVEKIT_URL'),
  apiKey: required('LIVEKIT_API_KEY'),
  apiSecret: required('LIVEKIT_API_SECRET')
})

export const roomService = (): RoomServiceClient => {
  const config = liveKitConfig()
  return new RoomServiceClient(config.url.replace(/^ws/, 'http'), config.apiKey, config.apiSecret)
}

export const opaqueSecret = (): string => randomBytes(32).toString('base64url')
export const newRoomName = (): string => `monitor-${opaqueSecret()}`

export const credentialHash = (secret: string): string => createHmac('sha256', required('CREDENTIAL_PEPPER'))
  .update(secret)
  .digest('hex')

export const validName = (name: unknown): string => {
  if (typeof name !== 'string') throw new HttpError(400, 'A device name is required')
  const clean = name.trim().replace(/\s+/g, ' ')
  if (clean.length < 1 || clean.length > 40) throw new HttpError(400, 'Device name must be 1 to 40 characters')
  return clean
}

export const authenticate = async (request: Request, roles?: MonitorDeviceRole[]): Promise<DeviceRecord> => {
  const header = request.headers.get('authorization') ?? ''
  const match = /^Device ([^.\s]+)\.(\S+)$/.exec(header)
  if (!match || !isUuid(match[1]) || !isSecret(match[2])) throw new HttpError(401, 'Device authorization required')

  // Validating the credential and recording last-seen is one statement.
  const [device] = await query<DeviceRecord>(
    `update devices d set last_seen_at = now()
       from monitors m
      where d.id = $1 and d.credential_hash = $2 and d.revoked_at is null and m.id = d.monitor_id
      returning d.id, d.household_id, d.monitor_id, d.member_id, d.display_name, d.role::text as role, m.room_name`,
    [match[1], credentialHash(match[2])]
  )
  if (!device) throw new HttpError(401, 'Device authorization failed')
  if (roles && !roles.includes(device.role)) throw new HttpError(403, 'This device cannot perform that action')
  return device
}

export const enforceRateLimit = async (key: string, maximumHits: number, windowSeconds = 300): Promise<void> => {
  const [row] = await query<{ allowed: boolean }>(
    'select consume_monitor_rate_limit($1, $2, $3) as allowed',
    [key, windowSeconds, maximumHits]
  )
  if (!row?.allowed) throw new HttpError(429, 'Too many requests')
}

export const fingerprint = (invite: string, requestId: string): string => {
  const hex = createHmac('sha256', required('CREDENTIAL_PEPPER')).update(`${invite}:${requestId}`).digest('hex')
  return (Number.parseInt(hex.slice(0, 12), 16) % 1_000_000).toString().padStart(6, '0').replace(/(\d{3})(\d{3})/, '$1 $2')
}

/** Maps a plpgsql `raise exception` message to an HTTP error, if it is one we raise on purpose. */
export const databaseRule = (error: unknown, rules: Record<string, HttpError>): never => {
  const message = error instanceof Error ? error.message : ''
  for (const [fragment, mapped] of Object.entries(rules)) {
    if (message.includes(fragment)) throw mapped
  }
  throw error
}
