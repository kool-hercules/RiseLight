import { createHmac, timingSafeEqual } from 'node:crypto'
import type { PresenceUpdate } from '../../../types/monitor'
import type { Later } from './connection'
import { settledMark } from './familyMark'
import type { AuthContext } from './server'
import { plainlyOn, presenceOf, type NurseryPresence, type SeenNursery } from './presence'

// A page left open all night asks every minute whether each iPad is on. Only
// LiveKit and the connection service know that, but checking who asks would
// keep the scale-to-zero database awake all night. So each full answer comes
// with a signed pass: which rooms this phone was just allowed to see, and how
// they were. With it, the next ones are answered without the database.
//
// It opens nothing: no stream, no token, no name. It counts only while nothing
// about the family has changed (familyMark.ts) and every iPad is plainly where
// the pass says, and never outlives a babysitter's access. Otherwise the
// database decides, in the same request. It ends within the hour all the same,
// for a change that could not be marked.

/** Sent with GET /nurseries. */
export const PASS_HEADER = 'x-riselight-pass'
/** From one hourly run of expire-sitters.ts to the next: ending sooner would wake the database for the pass alone. */
export const PASS_LIFETIME_MS = 60 * 60_000
/**
 * Passes end together, just after that run: everything that needs the database
 * then does so while it is awake anyway. Each page asks at its own second of
 * the minute that follows.
 */
const AFTER_THE_JOB_MS = 20_000

interface Pass {
  household: string
  /** The family's mark by then. Null if something was changing: such a pass never counts. */
  mark: string | null
  exp: number
  /** When a babysitter's access ends. */
  ends: number | null
  rooms: (SeenNursery & { on: boolean })[]
}

export const passEnd = (now: number, accessEnds: number | null): number =>
  Math.min((Math.floor((now - AFTER_THE_JOB_MS) / PASS_LIFETIME_MS) + 1) * PASS_LIFETIME_MS + AFTER_THE_JOB_MS, accessEnds ?? Infinity)

/** `authorization`: the phone's own header, its secret included. A pass is worth nothing without the one it was made for. */
const signatureOf = (payload: string, authorization: string): Buffer => {
  const pepper = process.env.CREDENTIAL_PEPPER
  if (!pepper) throw new Error('Missing CREDENTIAL_PEPPER')
  // A key of its own, so that nothing else signed with the pepper can pass for one.
  const key = createHmac('sha256', pepper).update('riselight nurseries pass v1').digest()
  return createHmac('sha256', key).update(`${payload}\n${authorization}`).digest()
}

const sign = (pass: Pass, authorization: string): string => {
  const payload = Buffer.from(JSON.stringify(pass)).toString('base64url')
  return `${payload}.${signatureOf(payload, authorization).toString('base64url')}`
}

const read = (text: string, authorization: string, now: number): Pass | null => {
  const [payload, signature, ...rest] = text.split('.')
  if (!payload || !signature || rest.length) return null
  const [given, expected] = [Buffer.from(signature, 'base64url'), signatureOf(payload, authorization)]
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null
  const pass = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as Pass
  return pass.exp > now ? pass : null
}

type Presence = Record<string, NurseryPresence>
const withPresence = (rooms: readonly SeenNursery[], presence: Presence): Pass['rooms'] => rooms.map(({ id, room_name, camera }) => ({
  id, room_name, camera: camera && { id: camera.id, seen: presence[id]?.lastSeenAt ?? camera.seen }, on: plainlyOn(presence[id])
}))

/** For a phone the database has just let in with this request, and what it was just told. `at`: before that was asked. */
export const nurseriesPass = (
  request: Request, { device, member }: AuthContext, mark: string | null, rooms: readonly SeenNursery[], presence: Presence, at: number
): string => {
  const ends = member?.access_expires_at ? new Date(member.access_expires_at).getTime() : null
  return sign({ household: device.household_id, mark, exp: passEnd(at, ends), ends, rooms: withPresence(rooms, presence) }, request.headers.get('authorization') ?? '')
}

/** When each iPad was last seen, by its device ID: the database isn't told while passes are used. */
export type LastSeen = ReadonlyMap<string, string>

/**
 * The answer to a phone with a pass, without the database. Otherwise why not:
 * the database has to be asked, and `seen` is what it doesn't know yet.
 */
export const answerFromPass = async (request: Request, later: Later = {}, now = Date.now()): Promise<{ answer: PresenceUpdate } | { seen: LastSeen }> => {
  const text = request.headers.get(PASS_HEADER)
  const authorization = request.headers.get('authorization')
  const pass = text && authorization ? read(text, authorization, now) : null
  if (!pass) return { seen: new Map() }
  const seen = { seen: new Map(pass.rooms.flatMap(({ camera }) => camera?.seen ? [[camera.id, camera.seen] as const] : [])) }
  // First: whoever lost access learns nothing more.
  if (!pass.mark || await settledMark(pass.household, later) !== pass.mark) return seen
  const presence = Object.fromEntries(await presenceOf(pass.household, pass.rooms))
  const same = pass.rooms.every(({ id, on }) => presence[id].online !== null && (!on || plainlyOn(presence[id])))
  if (!same || (pass.ends !== null && pass.ends <= Date.now())) return seen
  return {
    answer: {
      presence,
      accessEndsInSeconds: pass.ends === null ? null : Math.max(1, Math.ceil((pass.ends - Date.now()) / 1000)),
      // No longer than the first: only the database can let it in again.
      pass: sign({ ...pass, rooms: withPresence(pass.rooms, presence) }, authorization!)
    }
  }
}
