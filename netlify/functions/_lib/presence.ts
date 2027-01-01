import { deviceIdFromIdentity } from '../../../utils/monitorIdentity'
import { CAPTURE_ATTRIBUTE, captureReport, type CaptureReport } from '../../../utils/nurseryStatus'
import { apart, decodeNotices, NOTICES_ATTRIBUTE, type NoticesReport } from '../../../utils/roomNotice/noticeReport'
import { outsideLiveKit } from './connection'
import { query } from './db'
import { before, PRESENCE_LIMIT_MS } from './rooms'
import { roomService } from './server'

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

/**
 * Whether each nursery's own device is on and reachable now. The only place
 * that decides it: in its LiveKit room, or, where iPads may leave that, asleep
 * and heard from by the connection service within the last minute.
 */
export const nurseryPresence = async (
  householdId: string,
  nurseries: readonly { id: string; room_name: string }[]
): Promise<Map<string, NurseryPresence>> => {
  const cameras = await query<{ id: string; monitor_id: string; last_seen_at: Date | string | null }>(
    `select id, monitor_id, last_seen_at from devices where household_id = $1 and kind = 'nursery' and revoked_at is null`,
    [householdId]
  )
  const cameraOf = new Map(cameras.map(camera => [camera.monitor_id, camera]))
  const outside = outsideLiveKit(householdId, nurseries.map(nursery => nursery.id))
  // One limit for all rooms, and a room that can't be read hides only its own.
  const deadline = Date.now() + PRESENCE_LIMIT_MS
  const presence = new Map(await Promise.all(nurseries.map(async (nursery): Promise<[string, NurseryPresence]> => {
    const camera = cameraOf.get(nursery.id)
    const seen = camera?.last_seen_at ? new Date(camera.last_seen_at).toISOString() : null
    try {
      const participants = await before(deadline, roomService().listParticipants(nursery.room_name))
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
  // A connected nursery makes no requests for hours. Note that it was there,
  // so that once it is off, "last seen" isn't when it last happened to ask.
  const here = nurseries.filter(nursery => presence.get(nursery.id)?.online).map(nursery => cameraOf.get(nursery.id)!.id)
  if (here.length) {
    await query('update devices set last_seen_at = now() where id = any($1::uuid[]) and revoked_at is null', [here]).catch(() => undefined)
  }
  return presence
}
