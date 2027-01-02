import { deviceIdFromIdentity } from '../../../utils/monitorIdentity'
import type { NurseryStatus } from '../../../utils/connectionProtocol'
import { CAPTURE_ATTRIBUTE, captureReport, type CaptureReport } from '../../../utils/nurseryStatus'
import { apart, decodeNotices, NOTICES_ATTRIBUTE, type NoticesReport } from '../../../utils/roomNotice/noticeReport'
import { outsideLiveKit } from './connection'
import { query } from './db'
import { isHomeOnly } from './liveKitAccess'
import { participantsIn, PRESENCE_LIMIT_MS } from './rooms'

export interface NurseryPresence {
  /** Null when it couldn't be checked: unknown, never "off". */
  online: boolean | null
  /** When its device last proved it was there; null if it has no device. */
  lastSeenAt: string | null
  /** What it says about its camera and microphone. Null when off, or its page is from before it said. */
  capture: CaptureReport | null
  /** It has only just connected, and may not have said yet. */
  arriving?: boolean
  /** Out of LiveKit because nobody watches, and comes when called. Its camera is ready, unless it said otherwise. */
  asleep?: boolean
  /** Still out of LiveKit, but on its way there. */
  returning?: boolean
  /** What it says of alerts. Absent where the family has none, or its page is from before them. */
  notices?: NoticesReport
}
const withReport = (notices: NoticesReport | null): { notices?: NoticesReport } => notices ? { notices } : {}

/** A nursery says how its camera is as soon as it connects. */
const ARRIVING_MS = 15_000

/** A nursery and its own device, if it has one. */
export interface SeenNursery {
  id: string
  room_name: string
  camera: { id: string; seen: string | null } | null
}

/** Connected where it belongs, or asleep and ready to come: nothing to look into. */
export const plainlyOn = (presence: NurseryPresence | undefined): boolean => presence?.online === true && !presence.returning

/** An iPad that is never in LiveKit: what the connection service knows is all there is. */
const atHome = ({ camera }: SeenNursery, known: NurseryStatus | null | undefined): NurseryPresence => {
  const seen = camera?.seen ?? null
  if (!known) return { online: null, lastSeenAt: seen, capture: null }
  if (!camera || known.connectedDevice !== camera.id) return { online: false, lastSeenAt: seen, capture: null }
  // It says how its camera is right after it connects, in the same words as one that sleeps.
  return {
    online: true, lastSeenAt: new Date().toISOString(),
    ...(known.asleep ? { capture: known.capture === undefined ? 'ready' : captureReport(apart(known.capture).capture) ?? 'failed' } : { capture: null, arriving: true })
  }
}

/**
 * Whether each nursery's own device is on and reachable now. The only place
 * that decides it: in its LiveKit room, or, where iPads may leave that, asleep
 * and heard from by the connection service within the last minute. Doesn't ask
 * the database (nurseryPass.ts).
 */
export const presenceOf = async (householdId: string, nurseries: readonly SeenNursery[]): Promise<Map<string, NurseryPresence>> => {
  const outside = outsideLiveKit(householdId, nurseries.map(nursery => nursery.id))
  if (isHomeOnly(householdId)) {
    const known = await outside
    return new Map(nurseries.map(nursery => [nursery.id, atHome(nursery, known?.get(nursery.id))]))
  }
  // One limit for all rooms, and a room that can't be read hides only its own.
  const deadline = Date.now() + PRESENCE_LIMIT_MS
  return new Map(await Promise.all(nurseries.map(async (nursery): Promise<[string, NurseryPresence]> => {
    const { camera } = nursery
    const seen = camera?.seen ?? null
    try {
      const participants = await participantsIn(nursery.room_name, deadline)
      const device = participants.find(participant => deviceIdFromIdentity(participant.identity) === camera?.id)
      if (!device) {
        const away = await outside
        const known = away?.get(nursery.id)
        if (away && !known) return [nursery.id, { online: null, lastSeenAt: seen, capture: null }]
        if (!known || !camera || known.connectedDevice !== camera.id) return [nursery.id, { online: false, lastSeenAt: seen, capture: null }]
        const said = known.capture === undefined ? null : apart(known.capture)
        return [nursery.id, {
          online: true, lastSeenAt: new Date().toISOString(),
          // Called, or going back by itself, it isn't ready until it is there.
          ...(known.asleep ? { capture: said ? captureReport(said.capture) ?? 'failed' : 'ready', asleep: true, ...withReport(said?.notices ?? null) } : { capture: null, returning: true })
        }]
      }
      const capture = captureReport(device.attributes?.[CAPTURE_ATTRIBUTE])
      const arriving = !capture && Date.now() - Number(device.joinedAt ?? 0) * 1000 < ARRIVING_MS
      return [nursery.id, { online: true, lastSeenAt: new Date().toISOString(), capture, ...(arriving ? { arriving } : {}), ...withReport(decodeNotices(device.attributes?.[NOTICES_ATTRIBUTE])) }]
    } catch {
      return [nursery.id, { online: null, lastSeenAt: seen, capture: null }]
    }
  })))
}

/**
 * The same for nurseries as the database has them. `lastSeen`: when a device was
 * seen since the database was last told, by its ID.
 */
export const lookAtNurseries = async (
  householdId: string, nurseries: readonly { id: string; room_name: string }[], lastSeen: ReadonlyMap<string, string> = new Map()
): Promise<{ rooms: SeenNursery[]; presence: Map<string, NurseryPresence> }> => {
  const cameras = await query<{ id: string; monitor_id: string; last_seen_at: Date | string | null }>(
    `select id, monitor_id, last_seen_at from devices where household_id = $1 and kind = 'nursery' and revoked_at is null`,
    [householdId]
  )
  const cameraOf = new Map(cameras.map(({ id, monitor_id, last_seen_at }) => {
    const known = last_seen_at ? new Date(last_seen_at).toISOString() : null
    const since = lastSeen.get(id)
    return [monitor_id, { id, known, seen: since && (!known || since > known) ? since : known }]
  }))
  const rooms = nurseries.map(({ id, room_name }): SeenNursery => {
    const camera = cameraOf.get(id)
    return { id, room_name, camera: camera ? { id: camera.id, seen: camera.seen } : null }
  })
  const presence = await presenceOf(householdId, rooms)
  // A connected nursery makes no requests for hours. Note that it was there,
  // so that once it is off, "last seen" isn't when it last happened to ask.
  const seen = nurseries.flatMap(({ id }): [string, string][] => {
    const camera = cameraOf.get(id)
    const at = presence.get(id)?.lastSeenAt
    return camera && at && at !== camera.known ? [[camera.id, at]] : []
  })
  if (seen.length) {
    await query(
      `update devices d set last_seen_at = greatest(d.last_seen_at, least(seen.at, now()))
         from unnest($1::uuid[], $2::timestamptz[]) as seen(id, at) where d.id = seen.id and d.revoked_at is null`,
      [seen.map(([id]) => id), seen.map(([, at]) => at)]
    ).catch(() => undefined)
  }
  return { rooms, presence }
}

export const nurseryPresence = async (
  householdId: string, nurseries: readonly { id: string; room_name: string }[]
): Promise<Map<string, NurseryPresence>> => (await lookAtNurseries(householdId, nurseries)).presence
