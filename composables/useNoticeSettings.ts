import { computed, reactive, readonly, ref, shallowRef, type ComputedRef } from 'vue'
import type { DeviceCredential } from '../types/monitor'
import { inLimit, TOKEN_LIMIT_MS } from '../utils/inLimit'
import { forgetNoticeSettings, getNoticeSettings, saveNoticeSetting, type NoticeSettings } from '../utils/monitorApi'
import { MonitorAudio } from '../utils/nativeMonitorAudio'
import { canHavePush, mayAskForPush, pushAddress, showsAlerts, stopPush } from '../utils/pushAddress'
import type { PhoneToTell, RoomToTellOf } from '../utils/roomNotice/noticeSetting'
import type { NoticeChoice } from '../utils/roomNotice/noticeSign'
import { getBrowserStorage, safeGetItem, safeRemoveItem, safeSetItem } from '../utils/safeStorage'
import { useNurseries } from './useNurseries'

// Alerts from rooms nobody watches, as this phone chooses them. Each request here may
// wake the database, so there is none that nobody asked for: the choices are loaded when
// the setting is opened, and the address is sent when it is new, or once a day.

export const PUSH_ADDRESS_STORAGE_KEY = 'riselight-push-address-v1'
const SEND_AGAIN_MS = 24 * 3_600_000
/** Leaving the family doesn't wait longer than this for our server, */
export const LEAVE_LIMIT_MS = 5_000
/** nor than this for what is still being saved, */
export const SAVES_LIMIT_MS = 2_000
/** nor than this for iOS. */
export const STOP_LIMIT_MS = 3_000

/** The link our server last offered alerts to. Kept, as a phone at home may not hear it again for a while. */
export const OFFERED_STORAGE_KEY = 'riselight-notices-offered-v1'
/** The link that ever sent an address or a choice, or tried to: only then is there something to forget. */
export const USED_STORAGE_KEY = 'riselight-notices-used-v1'
/** Our server may still have this phone's address under a link it has left. */
export const LEFTOVER_STORAGE_KEY = 'riselight-notices-leftover-v1'
const stored = (key: string): string | null => safeGetItem(getBrowserStorage(), key)
const store = (key: string, value: string): void => { safeSetItem(getBrowserStorage(), key, value) }
const drop = (key: string): void => { safeRemoveItem(getBrowserStorage(), key) }

const offeredTo = ref<string | null>(null)
/** As our server says with every answer that has to do with it. */
export const noteNoticesOffered = ({ deviceId }: Pick<DeviceCredential, 'deviceId'>, value: boolean): void => {
  offeredTo.value = value && canHavePush() ? deviceId : null
  if (offeredTo.value) store(OFFERED_STORAGE_KEY, deviceId)
  else drop(OFFERED_STORAGE_KEY)
}

const asked = <T>(ask: (signal: AbortSignal) => Promise<T>, limit = TOKEN_LIMIT_MS): Promise<T> => {
  const asking = new AbortController()
  return inLimit(ask(asking.signal), limit, () => asking.abort())
}

interface Sent { deviceId: string; address: string; at: number }
const lastSent = ({ deviceId }: DeviceCredential): Sent | null => {
  try {
    const sent = JSON.parse(safeGetItem(getBrowserStorage(), PUSH_ADDRESS_STORAGE_KEY) ?? 'null') as Partial<Sent> | null
    return sent?.deviceId === deviceId && typeof sent.address === 'string' && typeof sent.at === 'number' ? sent as Sent : null
  } catch {
    return null
  }
}

/** Links this phone has left, or is leaving: nothing is saved for them any more. */
const left = new Set<string>()
const saving = new Set<{ deviceId: string; done: Promise<unknown>; stop: () => void }>()
/** Everything this phone saves goes through here, so that nothing arrives after it has left. */
const save = async (credential: DeviceCredential, setting: Parameters<typeof saveNoticeSetting>[1]): Promise<boolean> => {
  const { deviceId } = credential
  if (left.has(deviceId)) return false
  store(USED_STORAGE_KEY, deviceId)
  const asking = new AbortController()
  const work = inLimit(saveNoticeSetting(credential, setting, asking.signal), TOKEN_LIMIT_MS, () => asking.abort())
  const one = { deviceId, done: work.catch(() => undefined), stop: () => { asking.abort(); saving.delete(one) } }
  saving.add(one)
  void one.done.then(() => saving.delete(one))
  const saved = await work
  if (left.has(deviceId)) return false
  noteNoticesOffered(credential, saved)
  return saved
}

/** `known`: our server has an address of this phone. Sends it only if it is another one, or a day has gone by. */
const keepAddress = async (credential: DeviceCredential, mayAsk: boolean, known: boolean): Promise<PhoneToTell> => {
  const found = await pushAddress(mayAsk)
  // Asking for the address also had iOS take alerts again.
  if (left.has(credential.deviceId)) {
    await stopLeftoverAlerts()
    return 'unknown'
  }
  if (found === 'refused') return 'blocked'
  const sent = lastSent(credential)
  if (!found) {
    // iOS may take alerts again all the same.
    await stopLeftoverAlerts()
    return known && sent ? 'ready' : 'unknown'
  }
  const age = Date.now() - (sent?.at ?? 0)
  if (known && sent?.address === found.address && age >= 0 && age < SEND_AGAIN_MS) return 'ready'
  if (!await save(credential, found).catch(() => false)) {
    await stopLeftoverAlerts()
    return 'unknown'
  }
  const { deviceId } = credential
  store(PUSH_ADDRESS_STORAGE_KEY, JSON.stringify({ deviceId, address: found.address, at: Date.now() } satisfies Sent))
  // Our server has moved the address here, away from any link before this one.
  drop(LEFTOVER_STORAGE_KEY)
  return 'ready'
}

/** No alerts from a family this phone has left, where our server couldn't be told. Until it has this phone's address under its new link. */
export const stopLeftoverAlerts = async (): Promise<void> => {
  if (canHavePush() && stored(LEFTOVER_STORAGE_KEY)) await inLimit(stopPush(), STOP_LIMIT_MS, () => undefined).catch(() => undefined)
}

/** When the app opens: the address may have changed. Only on a phone that has chosen alerts, and never with a question. */
export const refreshAddress = async (credential: DeviceCredential): Promise<void> => {
  if (offeredTo.value === credential.deviceId && lastSent(credential)) await keepAddress(credential, false, true)
}

/**
 * This phone is leaving its family. Never throws: if our server can't forget it now, the phone itself stops taking alerts.
 * True if it may still show some, for clearDeliveredAlerts() once it has left.
 */
export const leaveNotices = async (credential: DeviceCredential): Promise<boolean> => {
  if (!canHavePush() || credential.role === 'monitor') return false
  const { deviceId } = credential
  left.add(deviceId)
  // This phone's link is in the Keychain, and can outlive what the page has stored.
  const mayHaveSaved = [stored(USED_STORAGE_KEY), stored(OFFERED_STORAGE_KEY), offeredTo.value].includes(deviceId)
  noteNoticesOffered(credential, false)
  drop(PUSH_ADDRESS_STORAGE_KEY)
  if (!mayHaveSaved) return false
  // For another try, if leaving doesn't work.
  store(USED_STORAGE_KEY, deviceId)
  const last = [...saving].filter(one => one.deviceId === deviceId)
  const stop = (): void => last.forEach(one => one.stop())
  // One that had to be stopped may still get there, after everything was forgotten.
  const settled = await inLimit(Promise.all(last.map(one => one.done)), SAVES_LIMIT_MS, stop).then(() => true, () => false)
  const forgotten = await asked(signal => forgetNoticeSettings(credential, signal), LEAVE_LIMIT_MS).then(() => settled, () => false)
  if (!forgotten) {
    store(LEFTOVER_STORAGE_KEY, '1')
    await stopLeftoverAlerts()
  }
  return true
}

/** Leaving didn't work, so this phone is still in the family, and may choose again. */
export const stayInNotices = ({ deviceId }: DeviceCredential): void => { left.delete(deviceId) }

export const useNoticesOffered = (credential: () => Pick<DeviceCredential, 'deviceId'> | null): ComputedRef<boolean> => {
  offeredTo.value = canHavePush() ? stored(OFFERED_STORAGE_KEY) : null
  return computed(() => offeredTo.value !== null && offeredTo.value === credential()?.deviceId)
}

/** For each room, the last look at the iPads that had begun when a choice was saved. What it says is from before. */
const savedDuring = reactive(new Map<string, number>())
/** An iPad gets so long to start after a choice, before this phone finds anything wrong with it. */
export const STARTS_WITHIN_MS = 60_000
/** Rooms chosen for less than that ago. */
const justChosen = reactive(new Map<string, ReturnType<typeof setTimeout>>())
const noteChosen = (id: string): void => {
  clearTimeout(justChosen.get(id))
  justChosen.set(id, setTimeout(() => justChosen.delete(id), STARTS_WITHIN_MS))
}

/** For the setting while it is open. */
export const useNoticeSettings = (credential: () => DeviceCredential | null) => {
  const settings = shallowRef<NoticeSettings | null>(null)
  const failed = ref(false)
  const phone = ref<PhoneToTell>('checking')
  const saves = reactive(new Map<string, RoomToTellOf['save']>())
  /** Tapped while another choice for the same room was still being sent. The last one counts. */
  const tapped = reactive(new Map<string, NoticeChoice>())
  const choices = computed(() => new Map(settings.value?.offered ? settings.value.rooms.map(({ id, choice }) => [id, choice]) : []))
  const wantsAny = (): boolean => [...choices.value.values()].some(choice => choice !== 'off')
  const { looks, answeredLook } = useNurseries()
  /** The iPad hasn't been heard since this phone's last choice for the room. */
  const isStarting = (id: string): boolean => (savedDuring.get(id) ?? -1) >= answeredLook.value
  const isJustChosen = (id: string): boolean => justChosen.has(id)
  let loads = 0
  let reaches = 0
  let reaching = false
  /** Only the newest counts. Apart from `loads`, as a choice ends one but not the other. */
  const reach = async (from: DeviceCredential, mayAsk: boolean): Promise<void> => {
    const mine = ++reaches
    reaching = true
    const reached = await keepAddress(from, mayAsk, settings.value?.offered === true && settings.value.reachable)
    if (mine !== reaches) return
    reaching = false
    phone.value = reached
  }
  /** The phone's own answer, which our server has no part in. */
  const checkPermission = async (): Promise<void> => {
    const at = reaches
    const shows = await showsAlerts()
    if (at !== reaches) return
    if (!shows) phone.value = 'blocked'
    else if (phone.value === 'blocked') phone.value = 'checking'
  }

  const load = async (): Promise<void> => {
    const mine = ++loads
    const from = credential()
    if (!from) return
    failed.value = false
    const permission = wantsAny() ? checkPermission() : Promise.resolve()
    try {
      const next = await asked(signal => getNoticeSettings(from, signal))
      // A site without this answers with its page.
      if (typeof next.offered !== 'boolean') throw new Error('No settings')
      if (mine !== loads) return
      settings.value = next
      for (const [id, save] of saves) if (save === 'failed') saves.delete(id)
      if (!left.has(from.deviceId)) noteNoticesOffered(from, next.offered)
      // Whether alerts get here matters only once some are chosen.
      if (next.offered && wantsAny()) await reach(from, false)
    } catch {
      if (mine === loads) failed.value = true
    } finally {
      await permission
      // Allowed again, but what was to look further ended before it did.
      if (phone.value === 'checking' && wantsAny() && !reaching) await reach(from, false)
    }
  }

  const send = async (from: DeviceCredential, id: string, choice: NoticeChoice): Promise<boolean> => {
    // What is being loaded may be from before this.
    loads++
    try {
      // First, so that the iPad is asked once, for a phone that can be told. With iOS's question, if it was never asked.
      if (choice !== 'off' && !wantsAny()) await reach(from, true)
      if (!await save(from, { nurseryId: id, choice })) throw new Error('Not saved')
      savedDuring.set(id, looks())
      const now = settings.value
      if (now?.offered) settings.value = { ...now, reachable: now.reachable || phone.value === 'ready', rooms: now.rooms.map(room => room.id === id ? { id, choice } : room) }
      return true
    } catch {
      return false
    } finally {
      // Nor does what was asked for meanwhile count, which may have been read before this was saved.
      loads++
    }
  }
  /** One at a time for each room, and then whatever was tapped meanwhile. True if the last one was saved. */
  const sendAll = async (id: string, choice: NoticeChoice, byHand: boolean): Promise<boolean> => {
    const from = credential()
    if (!from) return false
    if (saves.get(id) === 'saving') {
      tapped.set(id, choice)
      return false
    }
    saves.set(id, 'saving')
    let saved = await send(from, id, choice)
    for (let next = tapped.get(id); next !== undefined && next !== choice; next = tapped.get(id)) {
      [choice, byHand] = [next, true]
      saved = await send(from, id, choice)
    }
    tapped.delete(id)
    if (saved && byHand) noteChosen(id)
    // Sent again, our server has it already: one that doesn't get there changes nothing.
    if (saved || !byHand) saves.delete(id)
    else saves.set(id, 'failed')
    return saved
  }
  const choose = (id: string, choice: NoticeChoice): Promise<boolean> => sendAll(id, choice, true)

  let sentAgain = ''
  /** For the iPads that show nothing on: one may have missed the news of a choice. Sends one a tap, and another one the next time. */
  const sendAgain = async (ids: readonly string[]): Promise<boolean> => {
    const id = ids[(ids.indexOf(sentAgain) + 1) % ids.length]
    const choice = id && choices.value.get(id)
    if (!choice || choice === 'off' || phone.value !== 'ready' || saves.has(id)) return false
    sentAgain = id
    return sendAll(id, choice, false)
  }

  /** iOS's own question, or, once that was answered, this app's page in Settings. */
  const allow = async (): Promise<void> => {
    const from = credential()
    if (!from) return
    if (!await mayAskForPush()) return void await MonitorAudio.allowNotifications().catch(() => undefined)
    await reach(from, true)
  }

  return { settings: readonly(settings), failed: readonly(failed), phone: readonly(phone), saves: readonly(saves), tapped: readonly(tapped), choices, isStarting, isJustChosen, load, choose, sendAgain, allow }
}
