import type { Context } from '@netlify/functions'
import type { Notice } from '../../../utils/roomNotice/noticeLimits'
import type { NoticeChoice } from '../../../utils/roomNotice/noticeSign'
import { inLimit } from '../../../utils/inLimit'
import { pushKey, sendToPhones } from './applePush'
import { isListed, keepTrying, listed, nurseriesOf, wakeNursery } from './connection'
import { query } from './db'
import { tellRoom } from './rooms'
import { isUuid } from './server'

// Alerts of sound and movement in a room no phone is watching. Off unless the family
// is listed in NOTICE_HOUSEHOLDS and Apple's push key is set (applePush.ts). For any
// other family nothing here asks the database.

/** For each room within an hour. A crying hour takes 3. */
export const MOST_PER_HOUR = 6
/** Longer than sending can take (applePush.ts). After it, another try may send. */
const SENDING_S = 15
/** A phone's or an iPad's token never waits longer for this. */
const CHOICE_LIMIT_MS = 2_000

interface NurseryDevice { kind: string; household_id: string; monitor_id: string }
type Later = Partial<Pick<Context, 'waitUntil'>>
interface PhoneToTell { device_id: string; choice: Exclude<NoticeChoice, 'off'>; kind: string; address: string }

export const noticesOn = (householdId: string): boolean => isListed(process.env.NOTICE_HOUSEHOLDS, householdId) && pushKey() !== null

const report = (what: string, error: unknown): void =>
  console.error(`Room notices: ${what} failed`, error instanceof Error ? error.message : 'Unknown error')

const phonesOf = (nurseryId: string): Promise<PhoneToTell[]> => query<PhoneToTell>('select * from notice_phones($1)', [nurseryId])

/** What this room's phones want between them. */
const chosenFor = async ({ monitor_id }: NurseryDevice): Promise<NoticeChoice> => {
  const choices = (await phonesOf(monitor_id)).map(({ choice }) => choice)
  return choices.includes('sound and movement') ? 'sound and movement' : choices[0] ?? 'off'
}

/**
 * What an iPad is asked to listen and look for, or null for nothing. Never for a page
 * that doesn't say it can report trouble: it would listen, but phones would read
 * Ready for a room that can't be heard. 'unknown' if it couldn't be looked up, which
 * is not Off, and never keeps the iPad from its token.
 */
export const noticesFor = async (
  device: NurseryDevice, reportsTrouble: boolean, chosen = chosenFor
): Promise<Exclude<NoticeChoice, 'off'> | 'unknown' | null> => {
  if (device.kind !== 'nursery' || !reportsTrouble || !noticesOn(device.household_id)) return null
  try {
    const choice = await inLimit(chosen(device), CHOICE_LIMIT_MS, () => undefined)
    return choice === 'off' ? null : choice
  } catch (error) {
    report('looking up what phones chose', error)
    return 'unknown'
  }
}

/** The same in an answer to the iPad. One that is not known is said apart, so that no page takes it for a choice. */
export const saidNotices = (notices: Awaited<ReturnType<typeof noticesFor>>): { notices?: string; noticesUnknown?: true } =>
  notices === 'unknown' ? { noticesUnknown: true } : notices ? { notices } : {}

/**
 * Has these nurseries' iPads ask again what phones chose, so that a microphone nobody
 * wants any more goes off now, and not hours later. One in LiveKit hears it there, and
 * one that left is called back. Whatever doesn't get through is tried again after the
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
    const told = await Promise.allSettled(rooms.map(room => tellRoom(room.room_name, { displayName: room.display_name, notices: asked })))
    left = rooms.filter((_, at) => told[at].status === 'rejected').map(({ id }) => id)
    if (left.length) throw new Error('Not every iPad was told')
  }
  const wake = async (): Promise<void> => {
    await Promise.all((nurseries ?? await nurseriesOf(householdId)).map(id => wakeNursery(householdId, id, later)))
  }
  const now = (what: string, work: () => Promise<void>): Promise<void> => work().catch(error => {
    report(what, error)
    later.waitUntil?.(keepTrying(work))
  })
  await Promise.all([now('telling an iPad', tell), now('calling an iPad', wake)])
}

/** After somebody may have lost access: what the family's iPads were asked for may be nobody's wish any more. */
export const accessEnded = async (householdId: string, later?: Later): Promise<void> => {
  if (noticesOn(householdId)) await askAgain(householdId, null, later)
}
/** The same where it isn't known whose access ended. */
export const accessEndedSomewhere = async (): Promise<void> => {
  await Promise.all(listed(process.env.NOTICE_HOUSEHOLDS).filter(isUuid).map(id => accessEnded(id)))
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
 */
export const tellPhones = async (
  household: string, nursery: { id: string; display_name: string }, { id, notice }: { id: string; notice: Notice }, later?: Later
): Promise<'over' | 'again'> => {
  const nurseryId = nursery.id
  const key = isListed(process.env.NOTICE_HOUSEHOLDS, household) ? pushKey() : null
  const phones = key ? (await phonesOf(nurseryId)).filter(({ choice }) => notice === 'sound' || choice === 'sound and movement') : []
  if (!key || !phones.length) {
    // It was asked for this once, and hasn't heard that nobody wants it any more.
    await askAgain(household, [nurseryId], later)
    return 'over'
  }
  const [{ taken }] = await query<{ taken: { status: 'send' | 'busy' | 'done' | 'limited'; told?: string[] } }>(
    'select take_room_notice($1, $2, $3, $4) as taken', [id, nurseryId, MOST_PER_HOUR, SENDING_S])
  if (taken.status !== 'send') return taken.status === 'busy' ? 'again' : 'over'

  const waiting = phones.filter(({ device_id }) => !taken.told?.includes(device_id))
  const results = await sendToPhones(key, waiting.map(({ address }) => ({ address, nurseryId, room: nursery.display_name, notice })))
  const told = waiting.filter((_, at) => results[at].outcome === 'sent').map(({ device_id }) => device_id)
  const over = results.every(({ outcome }) => outcome !== 'failed')
  await query(
    `update room_notices set told_device_ids = told_device_ids || $2::uuid[], sending_until = null,
       done_at = case when $3::boolean then now() end where id = $1`, [id, told, over])
  const gone = results.flatMap((result, at) => result.outcome === 'gone' ? [forgetGone(waiting[at].device_id, waiting[at].address, result.since)] : [])
  if (gone.length) {
    await Promise.all(gone).catch(error => report('forgetting an address', error))
    await askAgain(household, [nurseryId], later)
  }
  return over ? 'over' : 'again'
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

/** A phone that leaves its family, or wants none of it any more. */
export const forgetPhone = async (device: { id: string; household_id: string }, later?: Later): Promise<void> => {
  const chosen = [...(await choicesOf(device.id)).keys()]
  await query('with chosen as (delete from notice_choices where device_id = $1) delete from push_addresses where device_id = $1', [device.id])
  if (chosen.length) await askAgain(device.household_id, chosen, later)
}

/** Once a day, what no iPad cleared with its next alert. */
export const forgetOldNotices = async (): Promise<void> => {
  if (process.env.NOTICE_HOUSEHOLDS) await query(`delete from room_notices where created_at <= now() - interval '1 hour'`)
}
