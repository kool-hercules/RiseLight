import { createHmac, randomBytes } from 'node:crypto'
import { RoomServiceClient } from 'livekit-server-sdk'
import { HttpError } from './http'
import { query } from './db'
import type { MonitorDeviceRole } from '../../../types/monitor'
import { can, legacyRole, type Actor, type DeviceKind, type FamilyAction, type MemberRole } from './permissions'

export interface DeviceRecord {
  id: string
  household_id: string
  /** The device's home nursery. A member device can choose another: see nurseries.ts. */
  monitor_id: string
  member_id: string | null
  display_name: string
  kind: DeviceKind
  /** The legacy role older clients understand (see legacyRole). */
  role: MonitorDeviceRole
  room_name: string
}

export interface MemberRecord {
  id: string
  display_name: string
  access_role: MemberRole
  access_expires_at: string | null
}

export interface AuthContext {
  device: DeviceRecord
  /** Null for the nursery device. */
  member: MemberRecord | null
  household: { id: string; display_name: string }
  actor: Actor
}

/** How long a join request from today's in-person pairing code waits for approval. */
export const PAIRING_REQUEST_LIFETIME_SECONDS = 30 * 60

// Old clients send no X-RiseLight-Client header; the contract migration waits
// until no active device has made such a request in 30 days.
const CLIENT_VERSION = /^[A-Za-z0-9][A-Za-z0-9 ._;=/+-]{0,63}$/
export const clientVersion = (request: Request): string | null => {
  const value = request.headers.get('x-riselight-client')?.trim() ?? ''
  return CLIENT_VERSION.test(value) ? value : null
}

/** The CLIENT_API_LEVEL a request was made with; 0 for clients that don't say. */
export const clientApiLevel = (request: Request): number =>
  Number(/; api=(\d{1,4})$/.exec(clientVersion(request) ?? '')?.[1] ?? 0)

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
  // Seconds per attempt; the SDK's default is 10. On LiveKit Cloud it tries up to
  // three regions, but only once if this is under 5. With region discovery and
  // pauses one call can then take 17.6 s, so callers set their own limit on the
  // whole (see rooms.ts).
  return new RoomServiceClient(config.url.replace(/^ws/, 'http'), config.apiKey, config.apiSecret, { requestTimeout: 5 })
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

/**
 * Validates the device credential and returns who is acting. Refuses a revoked
 * device, a removed member, a member whose access has expired, a removed
 * nursery and a deleted family, all in the same statement that records
 * last-seen and the client version. With an action, also checks permission.
 *
 * An expired sitter is refused here the moment the window ends; the scheduled
 * expire-sitters.ts then revokes their devices and ends open connections.
 */
export const authenticate = async (request: Request, action?: FamilyAction): Promise<AuthContext> => {
  const header = request.headers.get('authorization') ?? ''
  const match = /^Device ([^.\s]+)\.(\S+)$/.exec(header)
  if (!match || !isUuid(match[1]) || !isSecret(match[2])) throw new HttpError(401, 'Device authorization required')

  const [row] = await query<{
    id: string
    household_id: string
    monitor_id: string
    member_id: string | null
    display_name: string
    kind: DeviceKind
    room_name: string
    household_display_name: string
    member_display_name: string | null
    access_role: MemberRole | null
    access_expires_at: string | null
  }>(
    `with touched as (
       update devices d set
         last_seen_at = now(),
         client_version = coalesce($3, d.client_version),
         client_version_seen_at = case when $3::text is null then d.client_version_seen_at else now() end,
         legacy_client_seen_at = case when $3::text is null then now() else d.legacy_client_seen_at end
        where d.id = $1 and d.credential_hash = $2 and d.revoked_at is null
          and exists (select 1 from households h where h.id = d.household_id and h.deleted_at is null)
          and (
            (d.kind = 'nursery' and exists (select 1 from monitors n where n.id = d.monitor_id and n.removed_at is null))
            or (d.kind = 'member' and exists (
              select 1 from members m
               where m.id = d.member_id and m.removed_at is null
                 and (m.access_expires_at is null or m.access_expires_at > now())
            ) and exists (
              -- Until F4 re-homes member devices when a nursery is removed,
              -- a device whose home nursery is gone must not get its room.
              select 1 from monitors n where n.id = d.monitor_id and n.removed_at is null
            ))
          )
       returning d.id, d.household_id, d.monitor_id, d.member_id, d.display_name, d.kind
     )
     select t.id, t.household_id, t.monitor_id, t.member_id, t.display_name, t.kind::text as kind,
            n.room_name, h.display_name as household_display_name,
            m.display_name as member_display_name, m.access_role::text as access_role, m.access_expires_at
       from touched t
       join monitors n on n.id = t.monitor_id
       join households h on h.id = t.household_id
       left join members m on m.id = t.member_id`,
    [match[1], credentialHash(match[2]), clientVersion(request)]
  )
  if (!row) throw new HttpError(401, 'Device authorization failed')

  // The actor comes from the device's kind, never from what happens to be
  // missing: a member device without its member data is refused rather than
  // treated as the (more powerful) nursery.
  let member: MemberRecord | null = null
  let actor: Actor
  if (row.kind === 'nursery') {
    actor = { kind: 'nursery' }
  } else if (row.kind === 'member' && row.member_id && row.access_role) {
    member = { id: row.member_id, display_name: row.member_display_name ?? row.display_name, access_role: row.access_role, access_expires_at: row.access_expires_at }
    actor = { kind: 'member', memberId: member.id, role: member.access_role }
  } else {
    throw new HttpError(401, 'Device authorization failed')
  }
  const context: AuthContext = {
    device: {
      id: row.id,
      household_id: row.household_id,
      monitor_id: row.monitor_id,
      member_id: row.member_id,
      display_name: row.display_name,
      kind: row.kind,
      role: legacyRole(row.kind, member?.access_role ?? null),
      room_name: row.room_name
    },
    member,
    household: { id: row.household_id, display_name: row.household_display_name },
    actor
  }
  if (action && !can(actor, action)) throw new HttpError(403, 'This device cannot perform that action')
  return context
}

/** Counts a hit; false once the limit is reached. */
export const consumeRateLimit = async (key: string, maximumHits: number, windowSeconds = 300): Promise<boolean> => {
  const [row] = await query<{ allowed: boolean }>(
    'select consume_monitor_rate_limit($1, $2, $3) as allowed',
    [key, windowSeconds, maximumHits]
  )
  return row?.allowed === true
}

export const enforceRateLimit = async (key: string, maximumHits: number, windowSeconds = 300): Promise<void> => {
  if (!await consumeRateLimit(key, maximumHits, windowSeconds)) throw new HttpError(429, 'Too many requests')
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
