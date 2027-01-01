import type { Context } from '@netlify/functions'
import type { Notice } from '../../../utils/roomNotice/noticeLimits'
import type { NoticeChoice } from '../../../utils/roomNotice/noticeSign'
import { inLimit } from '../../../utils/inLimit'
import { pushKey, sendToPhones } from './applePush'
import { isListed, keepTrying, nurseriesOf, wakeNursery } from './connection'
import { query } from './db'
import { closeRooms, tellIPad } from './rooms'

// Alerts of sound and movement in a room no phone is watching. Off unless the family
// is listed in NOTICE_HOUSEHOLDS and Apple's push key is set (applePush.ts). For any
// other family nothing here asks the database, except to forget.

/**
 * For each room within an hour. The iPad holds back before this (allowance.ts): of sound it
 * sends at most 13 for crying and 3 for other noise. The rest is for one whose clock is wrong.
 */
export const MOST_PER_HOUR = { sound: 20, motion: 6 } as const
/** Longer than sending can take (applePush.ts). After it, another try may send. */
const SENDING_S = 15
/** After the response. Netlify ends a function after 60 seconds, and closing rooms before and in the last try can take 11 each. */
const RETRY_FOR_MS = 30_000
/** In case word of a change never arrived. Timers couldn't wait for weeks anyway. */
const ASK_AT_LEAST_EVERY_MS = 24 * 3_600_000
/** A phone's or an iPad's token never waits longer for this. */
const CHOICE_LIMIT_MS = 2_000

interface NurseryDevice { kind: string; household_id: string; monitor_id: string }
type Later = Partial<Pick<Context, 'waitUntil'>>
interface PhoneToTell { device_id: string; choice: Exclude<NoticeChoice, 'off'>; kind: string; address: string; ends_in_ms: number | null }

export const noticesOn = (householdId: string): boolean => isListed(process.env.NOTICE_HOUSEHOLDS, householdId) && pushKey() !== null

const report = (what: string, error: unknown): void =>
  console.error(`Room notices: ${what} failed`, error instanceof Error ? error.message : 'Unknown error')

const phonesOf = (nurseryId: string): Promise<PhoneToTell[]> => query<PhoneToTell>('select * from notice_phones($1)', [nurseryId])

/** What this room's phones want between them, and how soon one of them loses access. */
const chosenFor = async ({ monitor_id }: NurseryDevice): Promise<{ choice: NoticeChoice; endsInMs: number | null; allEndInMs: number | null }> => {
  const phones = await phonesOf(monitor_id)
  const ends = phones.flatMap(({ ends_in_ms }) => ends_in_ms ?? [])
  return {
    choice: phones.some(({ choice }) => choice === 'sound and movement') ? 'sound and movement' : phones[0]?.choice ?? 'off',
    endsInMs: ends.length ? Math.min(...ends) : null,
    allEndInMs: ends.length === phones.length && ends.length ? Math.max(...ends) : null
  }
}

/** An iPad that is off, asleep or on its way: nothing is broken. */
class NotThere extends Error {}

/** Without `notices`, nobody wants to be told. Empty where alerts are off altogether. */
export interface NoticesAnswer {
  notices?: Exclude<NoticeChoice, 'off'>
  /** So long this holds at most, because somebody's access ends then: the iPad asks again. Not a time of day, which its clock may not share. */
  noticesAskInMs?: number
  /** So soon everybody who wants to be told has lost access. Without an answer then, the iPad stops by itself. */
  noticesEndInMs?: number
  /** It couldn't be looked up, which is not Off. */
  noticesUnknown?: true
}

/**
 * What an iPad is asked to listen and look for, as every answer to it says. Nothing for a
 * page that doesn't say it follows later choices: an older one, open for weeks, would go on
 * listening after every phone chose Off, and couldn't tell phones how it goes. Never keeps the iPad from its token.
 */
export const noticesFor = async (device: NurseryDevice, followsChoices: boolean, chosen = chosenFor): Promise<NoticesAnswer> => {
  if (device.kind !== 'nursery' || !followsChoices || !noticesOn(device.household_id)) return {}
  try {
    const { choice, endsInMs, allEndInMs } = await inLimit(chosen(device), CHOICE_LIMIT_MS, () => undefined)
    return { ...(choice !== 'off' && { notices: choice }), noticesAskInMs: Math.min(endsInMs ?? Infinity, ASK_AT_LEAST_EVERY_MS), ...(allEndInMs !== null && { noticesEndInMs: allEndInMs }) }
  } catch (error) {
    report('looking up what phones chose', error)
    return { noticesUnknown: true }
  }
}

/**
 * Has these nurseries' iPads ask again what phones chose, so that a microphone nobody
 * wants any more goes off now, and not hours later. One in LiveKit hears it there, and
 * one that left is called back. Not hearing it in the room is not being told: it may
 * still be in an old one. Whatever doesn't get through is tried again after the
 * response. Never throws.
 */
export const askAgain = async (householdId: string, nurseries: string[] | null, later: Later = {}): Promise<void> => {
  const asked = crypto.randomUUID()
  let left = nurseries
  const tell = async (): Promise<void> => {
    // Names are read each time: this must not bring back one that was just changed.
    const rooms = await query<{ id: string; room_name: string; display_name: string }>(
      'select id, room_name, display_name from monitors where household_id = $1 and removed_at is null and ($2::uuid[] is null or id = any($2::uuid[]))',
      [householdId, left])
    const told = await Promise.allSettled(rooms.map(room => tellIPad(room.room_name, { displayName: room.display_name, notices: asked })))
    left = rooms.filter((_, at) => { const result = told[at]; return result.status === 'rejected' || !result.value }).map(({ id }) => id)
    if (told.some(({ status }) => status === 'rejected')) throw new Error('Not every iPad was told')
    if (left.length) throw new NotThere()
  }
  const wake = async (): Promise<void> => {
    await Promise.all((nurseries ?? await nurseriesOf(householdId)).map(id => wakeNursery(householdId, id, later)))
  }
  const now = (what: string, work: () => Promise<void>): Promise<void> => work().catch(error => {
    if (error instanceof NotThere) console.info('Room notices: an iPad is not in its room now')
    else report(what, error)
    later.waitUntil?.(keepTrying(work, RETRY_FOR_MS))
  })
  await Promise.all([now('telling an iPad', tell), now('calling an iPad', wake)])
}

/**
 * After somebody may have lost access: what the family's iPads were asked for may be
 * nobody's wish any more. `closed` says whether their old rooms were; an iPad left in one
 * would hear of nothing there, so closing them is tried again after the response.
 */
export const accessEnded = async (householdId: string, later: Later = {}, oldRooms: string[] = [], closed: Promise<boolean> = Promise.resolve(true)): Promise<void> => {
  if (!noticesOn(householdId)) return
  await Promise.all([askAgain(householdId, null, later), closed.then(all => {
    if (!all) later.waitUntil?.(keepTrying(async () => { if (!await closeRooms(oldRooms)) throw new Error('An old room is still open') }, RETRY_FOR_MS))
  })])
}

/** Forgets an address Apple says is gone, unless the phone gave it to us again since. */
const forgetGone = async (deviceId: string, address: string, since: number | null): Promise<void> => {
  await query(
    `delete from push_addresses where device_id = $1 and address = $2
       and ($3::bigint is null or registered_at <= to_timestamp($3::bigint / 1000.0))`, [deviceId, address, since])
}

/**
 * Tells the phones that want to know, as they are listed and chose at this moment.
 * 'again' if some couldn't be told: the same alert, sent again, goes only to those.
 * 'limited' if this room had too many, and nobody was told.
 */
export const tellPhones = async (
  household: string, nursery: { id: string; display_name: string }, { id, notice }: { id: string; notice: Notice }, later?: Later
): Promise<'over' | 'again' | 'limited'> => {
  const nurseryId = nursery.id
  const key = isListed(process.env.NOTICE_HOUSEHOLDS, household) ? pushKey() : null
  const phones = key ? (await phonesOf(nurseryId)).filter(({ choice }) => notice === 'sound' || choice === 'sound and movement') : []
  if (!key || !phones.length) {
    // It was asked for this once, and hasn't heard that nobody wants it any more.
    await askAgain(household, [nurseryId], later)
    return 'over'
  }
  const [{ taken }] = await query<{ taken: { status: 'send' | 'busy' | 'done' | 'limited'; told?: string[] } }>(
    'select take_room_notice($1, $2, $3, $4, $5) as taken', [id, nurseryId, notice, MOST_PER_HOUR[notice], SENDING_S])
  if (taken.status === 'limited') return 'limited'
  if (taken.status !== 'send') return taken.status === 'busy' ? 'again' : 'over'

  const waiting = phones.filter(({ device_id }) => !taken.told?.includes(device_id))
  const results = await sendToPhones(key, waiting.map(({ address }) => ({ address, nurseryId, room: nursery.display_name, notice })))
  const told = waiting.filter((_, at) => results[at].outcome === 'sent').map(({ device_id }) => device_id)
  const over = results.every(({ outcome }) => outcome !== 'failed')
  const save = (): Promise<unknown> => query(
    `update room_notices set told_device_ids = $2::uuid[], sending_until = null,
       done_at = case when $3::boolean then now() end where id = $1`, [id, [...taken.told ?? [], ...told], over])
  let saved = true
  await save().catch(error => {
    saved = false
    report('saving who was told', error)
    // Not if the iPad tries again: what that saves is newer.
    if (told.length) later?.waitUntil?.(keepTrying(save, RETRY_FOR_MS))
  })
  const gone = results.flatMap((result, at) => result.outcome === 'gone' ? [forgetGone(waiting[at].device_id, waiting[at].address, result.since)] : [])
  if (gone.length) {
    await Promise.all(gone).catch(error => report('forgetting an address', error))
    await askAgain(household, [nurseryId], later)
  }
  // Without a record of who was told, trying again would tell them twice. If this function
  // dies before it gets here that can still happen, 15 seconds on: better than nobody
  // being told. The second then takes the place of the first on the screen.
  return over || (!saved && told.length) ? 'over' : 'again'
}

/** What this phone chose for each room it may watch. */
export const choicesOf = async (deviceId: string): Promise<Map<string, NoticeChoice>> => new Map((await query<{ monitor_id: string; choice: NoticeChoice }>(
  'select monitor_id, choice from notice_choices where device_id = $1', [deviceId])).map(({ monitor_id, choice }) => [monitor_id, choice]))

export const isReachable = async (deviceId: string): Promise<boolean> =>
  (await query('select 1 from push_addresses where device_id = $1', [deviceId])).length > 0

/** Saves what a phone chose for one room, and only then has the iPad go by it. */
export const choose = async (device: { id: string; household_id: string }, nurseryId: string, choice: NoticeChoice, later?: Later): Promise<void> => {
  await (choice === 'off'
    ? query('delete from notice_choices where device_id = $1 and monitor_id = $2', [device.id, nurseryId])
    : query(`insert into notice_choices (device_id, monitor_id, choice) values ($1, $2, $3)
             on conflict (device_id, monitor_id) do update set choice = excluded.choice, chosen_at = now()`, [device.id, nurseryId, choice]))
  // Also if nothing changed: Off chosen again is somebody who still sees the microphone on.
  await askAgain(device.household_id, [nurseryId], later)
}

/**
 * Saves where a phone is reached. Without that its choices count for nothing, so iPads
 * ask again if it is new, and if the same phone was linked before, perhaps in another family.
 */
export const saveAddress = async (deviceId: string, kind: string, address: string, later?: Later): Promise<void> => {
  const concerned = await query<{ household_id: string; nurseries: string[] }>('select * from save_push_address($1, $2, $3)', [deviceId, kind, address])
  await Promise.all(concerned.map(({ household_id, nurseries }) => askAgain(household_id, nurseries, later)))
}

/** A phone that leaves its family, or wants none of it any more. Also where alerts are off by now. */
export const forgetPhone = async (device: { id: string; household_id: string }, later?: Later): Promise<void> => {
  const chosen = (await query<{ monitor_id: string }>(
    'select forget_phones(array[$1::uuid]) as monitor_id', [device.id]))
    .map(({ monitor_id }) => monitor_id)
  if (chosen.length) await askAgain(device.household_id, chosen, later)
}

/** Once a day, also while no family is listed: old alerts, and what is left of phones without access. */
export const forgetOldNotices = async (): Promise<void> => { await query('select forget_old_notices()') }
