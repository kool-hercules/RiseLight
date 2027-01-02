import type { Context } from '@netlify/functions'
import {
  CHECK_PASS_LIFETIME_MS, exportPublicKey, GRANT_LIFETIME_MS, importSigningKey, publicKeyOf, readStatement,
  SERVER_CALL_LIFETIME_MS, signStatement, TICKET_LIFETIME_MS, type Grant, type NurseryStatus, type PhoneTicket, type ServerCall
} from '../../../utils/connectionProtocol'
import { query } from './db'
import { isHomeOnly, isListed, listedFamilies, liveKitFamilies, liveKitIsLimited, standingOf } from './liveKitAccess'
import { clientVersion } from './server'

export { isListed }

// Our side of the connection service (services/connection), which a nursery
// iPad stays connected to while it is out of LiveKit, and which carries what an
// iPad and a phone say to set up a direct stream. Off unless both variables
// below are set and the family is listed in CONNECTION_HOUSEHOLDS; direct
// streaming also needs it listed in DIRECT_HOUSEHOLDS, and the iPhone app's in
// DIRECT_APP_HOUSEHOLDS too, and an iPad only leaves LiveKit where it is listed in
// IDLE_HOUSEHOLDS. Where LiveKit is only for approved families (liveKitAccess.ts), all
// others are on without being listed, as it is all they have. Nothing here may ever
// keep a phone from its media token.

const CALL_LIMIT_MS = 2_000
const ATTEMPTS = 2
// After the response, and well inside the minute Netlify lets a function run.
const RETRY_EVERY_MS = 5_000
const RETRY_FOR_MS = 40_000

export interface Service { url: string; key: CryptoKey }

/** Netlify's: lets work go on after the response. A scheduled function has none. */
export type Later = Partial<Pick<Context, 'waitUntil'>>

/** Whether this family has what such a list turns on. Only families set up by hand go by the lists. */
const isOn = (households: string | undefined, householdId: string): boolean =>
  standingOf(householdId) !== 'byHand' || isListed(households, householdId)
/** Whether the service is on for anybody. */
const isUsed = (): boolean => Boolean(process.env.CONNECTION_HOUSEHOLDS) || liveKitIsLimited()

const report = (what: string, error: unknown): void =>
  // Never an address: it names the nursery.
  console.error(`Connection service: ${what} failed`, error instanceof Error ? error.message : 'Unknown error')

/** The service, if it is set up and on for this family. Settings that can't be read count as off, so the iPad stays in LiveKit. */
export const connectionService = async (householdId: string): Promise<Service | null> =>
  isOn(process.env.CONNECTION_HOUSEHOLDS, householdId) ? setUpService() : null
const setUpService = async (): Promise<Service | null> => {
  const { CONNECTION_SERVICE_URL: url, CONNECTION_SIGNING_KEY: signingKey } = process.env
  if (!url || !signingKey) return null
  try {
    return { url: new URL(url).origin, key: await importSigningKey(signingKey) }
  } catch {
    // Not the error itself, which could repeat a setting.
    report('reading its settings', new Error('CONNECTION_SERVICE_URL or CONNECTION_SIGNING_KEY is not valid'))
    return null
  }
}

/** The service, if this family's phones may also be streamed to directly. */
export const directService = async (householdId: string): Promise<Service | null> =>
  isOn(process.env.DIRECT_HOUSEHOLDS, householdId) ? connectionService(householdId) : null

/** Whether this family's iPads may send a sharper picture on the home Wi-Fi. Nothing changes on LiveKit. */
export const isSharper = (householdId: string): boolean => isListed(process.env.SHARPER_HOUSEHOLDS, householdId)

/** Asked by the iPhone app, native or its pages. Android's and the browser's say otherwise. */
export const isPhoneApp = (request: Request): boolean => /^riselight-ios\b/.test(clientVersion(request) ?? '')

/**
 * The same for the device that asks. The iPhone app needs its family listed once
 * more, so that direct streaming in the browser never turns it on there. A
 * nursery iPad is never held back: it answers browsers too.
 */
export const directServiceFor = async (request: Request, device: { kind: string; household_id: string }): Promise<Service | null> =>
  device.kind === 'member' && isPhoneApp(request) && !isOn(process.env.DIRECT_APP_HOUSEHOLDS, device.household_id)
    ? null
    : directService(device.household_id)

/** The service, if this family's iPads may also leave LiveKit while nobody watches. Not where they are never in it. */
export const idleService = async (householdId: string): Promise<Service | null> =>
  !isHomeOnly(householdId) && isOn(process.env.IDLE_HOUSEHOLDS, householdId) ? connectionService(householdId) : null

const nurseryPath = (nurseryId: string): string => `/v1/nurseries/${nurseryId.toLowerCase()}`

interface Asking {
  nurseryId: string
  deviceId: string
  /**
   * When the request arrived, before the device's access was checked: if that
   * access ends in between, what we sign is older than the change and refused.
   */
  at: number
}

const socketUrl = ({ url }: Service, nurseryId: string): string => `${url.replace(/^http/, 'ws')}${nurseryPath(nurseryId)}/socket`

/** What an iPad needs to connect. */
export const nurseryTicket = async (
  service: Service, { householdId, nurseryId, deviceId, at }: Asking & { householdId: string }
): Promise<{ url: string; ticket: string; pass: string }> => {
  const claims = { nursery: nurseryId.toLowerCase(), device: deviceId, at }
  const [ticket, pass] = await Promise.all([
    signStatement(service.key, { aud: 'device', kind: 'nursery', ...claims, exp: at + TICKET_LIFETIME_MS }),
    signStatement(service.key, { aud: 'check', household: householdId, ...claims, exp: at + CHECK_PASS_LIFETIME_MS })
  ])
  return { url: socketUrl(service, nurseryId), ticket, pass }
}

/** What a phone needs to connect. */
export const phoneTicket = async (
  service: Service, { nurseryId, deviceId, at, purpose, accessEndsAt }: Asking & { purpose: PhoneTicket['purpose']; accessEndsAt: string | null }
): Promise<{ url: string; ticket: string }> => ({
  url: socketUrl(service, nurseryId),
  ticket: await signStatement(service.key, {
    aud: 'device', kind: 'member', nursery: nurseryId.toLowerCase(), device: deviceId, purpose, at, exp: at + TICKET_LIFETIME_MS,
    ...(accessEndsAt && { until: new Date(accessEndsAt).getTime() })
  })
})

/** Our word about one device and its certificate, for the other end of a direct stream, and the key to check that end's with. */
export const streamGrant = async (
  { key }: Service, { nurseryId, deviceId, at, kind, session, fingerprint, accessEndsAt }:
    Asking & Pick<Grant, 'kind' | 'session' | 'fingerprint'> & { accessEndsAt: string | null }
): Promise<{ grant: string; publicKey: string }> => ({
  grant: await signStatement(key, {
    aud: 'stream', kind, nursery: nurseryId.toLowerCase(), device: deviceId, ...(session && { session }), fingerprint, at,
    exp: Math.min(at + GRANT_LIFETIME_MS, accessEndsAt ? new Date(accessEndsAt).getTime() : Infinity)
  }),
  publicKey: await exportPublicKey(await publicKeyOf(key))
})

/** The phones that may watch this nursery now. */
export const phonesAllowed = async (householdId: string, nurseryId: string): Promise<string[]> => (await query<{ id: string }>(
  `select d.id
     from devices d
     join members m on m.id = d.member_id
    where d.household_id = $1 and d.kind = 'member' and d.revoked_at is null
      and m.removed_at is null and (m.access_expires_at is null or m.access_expires_at > now())
      and $2::uuid in (select member_nursery_ids(m.id))`,
  [householdId, nurseryId]
)).map(({ id }) => id)

type Action = 'wake' | 'check' | 'access-changed' | 'access' | 'status'
/** What a call says besides its name. `at` is when what it reports happened. */
type Details = Partial<Pick<ServerCall, 'at' | 'device' | 'devices'>>

const callOnce = async ({ url, key }: Service, nurseryId: string, action: Action, details: Details = {}): Promise<Response> => {
  const [method, path] = action === 'status' ? ['GET', nurseryPath(nurseryId)] : ['POST', `${nurseryPath(nurseryId)}/${action}`]
  const statement = await signStatement(key, {
    aud: 'server', method, path, at: Date.now(), ...details, exp: Date.now() + SERVER_CALL_LIFETIME_MS
  })
  const response = await fetch(`${url}${path}`, {
    method,
    headers: { authorization: `Bearer ${statement}` },
    signal: AbortSignal.timeout(CALL_LIMIT_MS / ATTEMPTS)
  })
  if (!response.ok && response.status !== 429) throw new Error(`Answered ${response.status}`)
  return response
}

/** Calls the service, twice at most and two seconds in all. Every call may safely arrive twice. Null if it failed. */
const call = async (service: Service, nurseryId: string, action: Action, details?: Details): Promise<{ status: NurseryStatus | null } | null> => {
  let failure: unknown
  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    try {
      const response = await callOnce(service, nurseryId, action, details)
      return { status: response.status === 429 ? null : await response.json() as NurseryStatus }
    } catch (error) {
      failure = error
    }
  }
  report(action, failure)
  return null
}

/** Goes on after the response, until this works or time runs out. Reported once already. */
export const keepTrying = async (work: () => Promise<unknown>, forMs = RETRY_FOR_MS): Promise<void> => {
  const stopAt = Date.now() + forMs
  while (Date.now() < stopAt) {
    await new Promise(resolve => { setTimeout(resolve, RETRY_EVERY_MS) })
    if (await work().then(() => true, () => false)) return
  }
}

/**
 * Calls the family's iPad back to LiveKit, if it left. Takes two seconds at
 * most and never throws. The service remembers a wake until it is answered, so
 * getting through once is enough. `wasHomeOnly`: a phone says that the family had no
 * LiveKit until now. Its iPad is then still on the service, even if the family is in none
 * of our lists, and asks our server again once it is called.
 */
export const wakeNursery = async (householdId: string, nurseryId: string, later: Later = {}, wasHomeOnly = false): Promise<void> => {
  try {
    const service = await (wasHomeOnly ? setUpService() : connectionService(householdId))
    if (service && !await call(service, nurseryId, 'wake')) later.waitUntil?.(keepTrying(() => callOnce(service, nurseryId, 'wake')))
  } catch (error) {
    report('wake', error)
  }
}

/**
 * What the service knows of each nursery's iPad, by nursery ID; null for one it
 * couldn't say anything about. Null altogether where iPads never leave LiveKit.
 * Takes two seconds at most and never throws.
 */
export const outsideLiveKit = async (householdId: string, nurseryIds: string[]): Promise<Map<string, NurseryStatus | null> | null> => {
  const service = isHomeOnly(householdId) ? await connectionService(householdId) : await idleService(householdId)
  return service && new Map(await Promise.all(nurseryIds.map(async (id): Promise<[string, NurseryStatus | null]> =>
    [id, (await call(service, id, 'status'))?.status ?? null])))
}

/** Nurseries where someone may have lost access, and the families they belong or belonged to. */
interface Change {
  households: string[]
  nurseries: string[] | (() => Promise<string[]>)
}

/**
 * Call it once a change of access is saved: whoever is connected to the service
 * at these nurseries must ask for a new ticket, and older ones are refused. The
 * service is told if it is on for any of the families. False if a nursery may
 * not have been told; it is then tried again after the response, and
 * sendAccess() makes up for it within the hour. Never throws.
 */
export const accessChanged = async (change: Change | (() => Promise<Change>), later: Later = {}): Promise<boolean> => {
  if (!isUsed()) return true
  const at = Date.now()
  let service: Service | undefined
  /** Null until it is known. */
  let left: Set<string> | null = null
  const tell = async (once: (service: Service, nursery: string) => Promise<unknown>): Promise<void> => {
    if (!left) {
      const { households, nurseries } = typeof change === 'function' ? await change() : change
      service = (await Promise.all(households.map(connectionService))).find(item => item !== null)
      left = new Set(!service ? [] : typeof nurseries === 'function' ? await nurseries() : nurseries)
    }
    const waiting = left
    await Promise.all(Array.from(waiting, async nursery => { if (await once(service!, nursery)) waiting.delete(nursery) }))
    if (waiting.size) throw new Error('Not every nursery was told')
  }
  try {
    await tell((to, nursery) => call(to, nursery, 'access-changed', { at }))
    return true
  } catch (error) {
    report('access-changed', error)
    later.waitUntil?.(keepTrying(() => tell((to, nursery) => callOnce(to, nursery, 'access-changed', { at }).catch(() => null))))
    return false
  }
}

/**
 * Tells the service who may use each nursery of every family listed for it, so
 * that a change it was never told of doesn't last. Of home-only families, those with a
 * phone that was linked or used lately, whose number has a limit (homeFamilies.ts). A nursery
 * that was removed, or whose family was, is for nobody; after a day nothing from before is valid.
 * With a family, only that one: it ends one device's connection and no other.
 */
export const sendAccess = async (householdId?: string): Promise<void> => {
  const limited = liveKitIsLimited()
  const households = (householdId && isHomeOnly(householdId) ? [householdId] : limited ? liveKitFamilies() : listedFamilies(process.env.CONNECTION_HOUSEHOLDS))
    .filter(id => !householdId || id === householdId)
  const others = limited && !householdId
  if (!households.length && !others) return
  // Before asking: whoever is let in meanwhile has something newer.
  const at = Date.now()
  const nurseries = await query<{ id: string; household_id: string; devices: string[] }>(
    `select n.id, n.household_id, array(
        select d.id::text
          from devices d
          left join members m on m.id = d.member_id
         where n.removed_at is null and h.deleted_at is null
           and d.household_id = n.household_id and d.revoked_at is null
           and case d.kind
             when 'nursery' then d.monitor_id = n.id
             else m.removed_at is null and (m.access_expires_at is null or m.access_expires_at > now())
                  and n.id in (select member_nursery_ids(m.id))
           end
      ) as devices
       from monitors n
       join households h on h.id = n.household_id
      where (n.household_id = any($1::uuid[])
             or $2 and exists (select 1 from devices u where u.household_id = n.household_id and u.kind = 'member'
                                  and greatest(u.last_seen_at, u.created_at, u.revoked_at) > now() - interval '30 days'))
        and coalesce(n.removed_at, 'infinity') > now() - interval '1 day'
        and coalesce(h.deleted_at, 'infinity') > now() - interval '1 day'`,
    [households, others]
  )
  await Promise.all(nurseries.map(async ({ id, household_id, devices }) => {
    const service = await connectionService(household_id)
    if (service) await call(service, id, 'access', { at, devices })
  }))
}

/** Every nursery a family has now. */
export const nurseriesOf = async (householdId: string): Promise<string[]> => (await query<{ id: string }>(
  'select id from monitors where household_id = $1 and removed_at is null', [householdId]
)).map(({ id }) => id)

/** Phones are in these LiveKit rooms without their iPad: calls it again, in case the first call never arrived. */
export const wakeWaiting = async (rooms: string[]): Promise<void> => {
  if (!rooms.length || !isUsed()) return
  const nurseries = await query<{ id: string; household_id: string }>(
    'select id, household_id from monitors where room_name = any($1::text[]) and removed_at is null', [rooms])
  await Promise.all(nurseries.map(({ id, household_id }) => wakeNursery(household_id, id)))
}

/**
 * Sends word to the iPad the way a wake would go, so that hearing it proves the
 * whole path. False if it can't have arrived, this iPad is no longer the
 * nursery's, or the family is switched off; 'limited' if asked too often; null
 * for a pass we didn't sign or that ran out.
 */
export const checkNursery = async (pass: string): Promise<boolean | 'limited' | null> => {
  const { CONNECTION_SIGNING_KEY } = process.env
  if (!CONNECTION_SIGNING_KEY) return false
  let key: CryptoKey
  try {
    key = await publicKeyOf(await importSigningKey(CONNECTION_SIGNING_KEY))
  } catch {
    return false
  }
  const statement = await readStatement(key, pass, 'check')
  if (!statement) return null
  const service = await idleService(statement.household)
  const answer = service && await call(service, statement.nursery, 'check', { device: statement.device })
  if (!answer) return false
  return answer.status ? answer.status.connectedDevice === statement.device : 'limited'
}
