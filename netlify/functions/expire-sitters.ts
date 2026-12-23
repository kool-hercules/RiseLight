import type { Config } from '@netlify/functions'
import { query } from './_lib/db'
import { roomService } from './_lib/server'

// Ends a babysitter's live view when their access window closes. The API
// already refuses them from that moment (authenticate), but a connection that
// is open keeps going: LiveKit renews tokens for connected participants. So
// every five minutes this looks for one, and expire_sitters() revokes their
// devices and rotates the rooms, which drops them.
//
// It asks LiveKit first and touches the database only when someone expired is
// connected (media-token puts the end of the window in the participant's
// metadata), plus once a day to tidy up the rest. Querying Postgres every five
// minutes would keep the scale-to-zero database awake around the clock.

const EVERY_MINUTES = 5
const DAILY_SWEEP_HOUR_UTC = 9

const isExpired = (metadata: string, now: number): boolean => {
  try {
    const until = (JSON.parse(metadata) as { accessExpiresAt?: unknown } | null)?.accessExpiresAt
    return typeof until === 'string' && Date.parse(until) <= now
  } catch {
    return false
  }
}

const someoneExpiredIsConnected = async (now: number): Promise<boolean> => {
  const service = roomService()
  for (const room of await service.listRooms()) {
    try {
      const participants = await service.listParticipants(room.name)
      if (participants.some(participant => isExpired(participant.metadata, now))) return true
    } catch {
      // The room closed in between.
    }
  }
  return false
}

export const expireSitters = async (now = new Date()): Promise<number> => {
  const daily = now.getUTCHours() === DAILY_SWEEP_HOUR_UTC && now.getUTCMinutes() < EVERY_MINUTES
  if (!daily && !await someoneExpiredIsConnected(now.getTime())) return 0
  const [row] = await query<{ result: { expiredMembers: number; previousRooms: string[] } }>('select expire_sitters() as result')
  await Promise.all(row.result.previousRooms.map(async room => {
    try {
      await roomService().deleteRoom(room)
    } catch {
      // Already closed. The access itself is gone either way.
    }
  }))
  return row.result.expiredMembers
}

export default async (): Promise<void> => {
  try {
    await expireSitters()
  } catch (error) {
    console.error('Expiring sitters failed', error instanceof Error ? error.message : 'Unknown error')
  }
}

export const config: Config = { schedule: '*/5 * * * *' }
