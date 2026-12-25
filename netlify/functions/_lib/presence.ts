import { deviceIdFromIdentity } from '../../../utils/monitorIdentity'
import { CAPTURE_ATTRIBUTE, captureReport, type CaptureReport } from '../../../utils/nurseryStatus'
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
}

/** A nursery says how its camera is as soon as it connects. */
const ARRIVING_MS = 15_000

/**
 * Whether each nursery's own device is on and reachable now. The only place
 * that decides it: today that means "in its LiveKit room", so a different
 * source needs a change here and nowhere else.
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
  // One limit for all rooms, and a room that can't be read hides only its own.
  const deadline = Date.now() + PRESENCE_LIMIT_MS
  const presence = new Map(await Promise.all(nurseries.map(async (nursery): Promise<[string, NurseryPresence]> => {
    const camera = cameraOf.get(nursery.id)
    const seen = camera?.last_seen_at ? new Date(camera.last_seen_at).toISOString() : null
    try {
      const participants = await before(deadline, roomService().listParticipants(nursery.room_name))
      const device = participants.find(participant => deviceIdFromIdentity(participant.identity) === camera?.id)
      if (!device) return [nursery.id, { online: false, lastSeenAt: seen, capture: null }]
      const capture = captureReport(device.attributes?.[CAPTURE_ATTRIBUTE])
      const arriving = !capture && Date.now() - Number(device.joinedAt ?? 0) * 1000 < ARRIVING_MS
      return [nursery.id, { online: true, lastSeenAt: new Date().toISOString(), capture, ...(arriving ? { arriving } : {}) }]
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
