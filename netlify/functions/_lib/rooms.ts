import { roomService } from './server'

// Closing a LiveKit room is what ends an open live view: revoking someone in
// the database only stops their next connection. So a failure here is never
// "already closed" by assumption. It is retried, logged, and reported to the
// caller, and expire-sitters.ts keeps looking for rooms that were missed.

const ATTEMPTS = 2

const isGone = (error: unknown): boolean => {
  const { code, status } = (error ?? {}) as { code?: unknown; status?: unknown }
  return code === 'not_found' || status === 404
}

const closeRoom = async (room: string): Promise<boolean> => {
  for (let attempt = 1; ; attempt++) {
    try {
      await roomService().deleteRoom(room)
      return true
    } catch (error) {
      if (isGone(error)) return true
      if (attempt < ATTEMPTS) continue
      // Not the room's name: whoever reads the logs has no use for it.
      console.error('Closing a live room failed', error instanceof Error ? error.message : 'Unknown error')
      return false
    }
  }
}

/** Drops everyone in these rooms, the nursery included; it then joins the current one. False if any may still be open. */
export const closeRooms = async (rooms: Iterable<string>): Promise<boolean> =>
  (await Promise.all(Array.from(new Set(rooms), closeRoom))).every(Boolean)

/** Who LiveKit says is connected. A room that can't be read is logged and left for the next run. */
export const connectedParticipants = async (): Promise<{ room: string; identity: string; metadata: string }[]> => {
  const service = roomService()
  const rooms = await service.listRooms()
  return (await Promise.all(rooms.map(async ({ name }) => {
    try {
      return (await service.listParticipants(name)).map(({ identity, metadata }) => ({ room: name, identity, metadata }))
    } catch (error) {
      if (!isGone(error)) console.error('Reading a live room failed', error instanceof Error ? error.message : 'Unknown error')
      return []
    }
  }))).flat()
}
