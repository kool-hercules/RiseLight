import type { ParticipantInfo } from 'livekit-server-sdk'
import type { NurseryNews } from '../../../utils/nurseryNews'
import { keepTrying, type Later } from './connection'
import { roomService } from './server'

// Closing a LiveKit room is what ends an open live view: revoking someone in
// the database only stops their next connection. So a failure here is never
// "already closed" by assumption. It is retried, logged, and reported to the
// caller, and expire-sitters.ts keeps looking for rooms that were missed.

const ATTEMPTS = 2

// Netlify ends a scheduled function after 30 seconds (others after 60), without
// a log line. expire-sitters.ts reads, then closes: 26 seconds at worst, which
// leaves 4 for the database. Each limit leaves room for the SDK to give up on
// one region (5 s), look up the others (2 s) and be answered by the next.
const READ_LIMIT_MS = 15_000
const CLOSE_LIMIT_MS = 11_000
// After the response: 11 + 30 + 5 + 4 seconds at worst, of the 60 there are.
const RETRY_FOR_MS = 30_000
const RETRY_LIMIT_MS = 4_000

/** Lists don't wait longer than this for who is online. */
export const PRESENCE_LIMIT_MS = 3_000

/** The call's answer, or an error once the deadline passes. The call itself can't be stopped. */
export const before = async <T>(deadline: number, call: Promise<T>): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([call, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('No answer in time')), Math.max(0, deadline - Date.now()))
    })])
  } finally {
    clearTimeout(timer)
  }
}

const isGone = (error: unknown): boolean => {
  const { code, status } = (error ?? {}) as { code?: unknown; status?: unknown }
  return code === 'not_found' || status === 404
}

/**
 * Who is in this room. LiveKit closes a room once everybody has left, and may
 * then say that it doesn't exist: nobody is in it. Only its own word for that
 * counts, not every 404: a wrong address gives one too.
 */
export const participantsIn = async (room: string, deadline: number): Promise<ParticipantInfo[]> => {
  try {
    return await before(deadline, roomService().listParticipants(room))
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code === 'not_found') return []
    throw error
  }
}

const closeRoom = async (room: string, deadline: number): Promise<boolean> => {
  for (let attempt = 1; ; attempt++) {
    try {
      await before(deadline, roomService().deleteRoom(room))
      return true
    } catch (error) {
      if (isGone(error)) return true
      if (attempt < ATTEMPTS && Date.now() < deadline) continue
      // Not the room's name: whoever reads the logs has no use for it.
      console.error('Closing a live room failed', error instanceof Error ? error.message : 'Unknown error')
      return false
    }
  }
}

/**
 * Drops everyone in these rooms, the nursery included; it then joins the current
 * one. False if any may still be open. With `later` it goes on trying after the
 * response: only for rooms that have been replaced, as nobody new joins those.
 */
export const closeRooms = async (rooms: Iterable<string>, later: Later = {}): Promise<boolean> => {
  const left = new Set(rooms)
  const close = async (limit: number): Promise<boolean> => {
    const deadline = Date.now() + limit
    await Promise.all(Array.from(left, async room => { if (await closeRoom(room, deadline)) left.delete(room) }))
    return !left.size
  }
  if (await close(CLOSE_LIMIT_MS)) return true
  later.waitUntil?.(keepTrying(async () => { if (!await close(RETRY_LIMIT_MS)) throw new Error('A room is still open') }, RETRY_FOR_MS))
  return false
}

/** Tells everyone in this room. Fails if they may not have heard; false if nobody is in it. */
export const tellRoom = async (room: string, news: NurseryNews): Promise<boolean> => {
  try {
    await before(Date.now() + PRESENCE_LIMIT_MS, roomService().updateRoomMetadata(room, JSON.stringify(news)))
    return true
  } catch (error) {
    if (isGone(error)) return false
    throw error
  }
}

/** The same, for its iPad. False if that isn't in it, whoever else is. */
export const tellIPad = async (room: string, news: NurseryNews): Promise<boolean> => {
  if (!await tellRoom(room, news)) return false
  const inside = await before(Date.now() + PRESENCE_LIMIT_MS, roomService().listParticipants(room)).catch(error => {
    if (isGone(error)) return []
    throw error
  })
  return inside.some(({ metadata }) => /"role":\s*"monitor"/.test(metadata))
}

/**
 * Tells everyone in a nursery's room its name now, and with `identify` (a new
 * value each time) asks its device to show it large. False if nobody was told.
 */
export const tellNursery = async (room: string, news: NurseryNews): Promise<boolean> => {
  try {
    return await tellRoom(room, news)
  } catch (error) {
    console.error('Telling a live room failed', error instanceof Error ? error.message : 'Unknown error')
    return false
  }
}

/** Who LiveKit says is connected. `joinedAt` is NaN where it doesn't say since when. A room that can't be read is logged and left for the next run. */
export const connectedParticipants = async (): Promise<{ room: string; identity: string; metadata: string; joinedAt: number }[]> => {
  const service = roomService()
  const deadline = Date.now() + READ_LIMIT_MS
  const rooms = await before(deadline, service.listRooms())
  return (await Promise.all(rooms.map(async ({ name }) => {
    try {
      return (await before(deadline, service.listParticipants(name))).map(({ identity, metadata, joinedAt }) => ({ room: name, identity, metadata, joinedAt: Number(joinedAt) * 1000 || NaN }))
    } catch (error) {
      if (!isGone(error)) console.error('Reading a live room failed', error instanceof Error ? error.message : 'Unknown error')
      return []
    }
  }))).flat()
}
