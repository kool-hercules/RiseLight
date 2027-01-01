import { computed, reactive, readonly, ref, shallowRef } from 'vue'
import type { DeviceCredential } from '../types/monitor'
import { inLimit, TOKEN_LIMIT_MS } from '../utils/inLimit'
import { forgetNoticeSettings, getNoticeSettings, saveNoticeSetting, type NoticeSettings } from '../utils/monitorApi'
import { MonitorAudio } from '../utils/nativeMonitorAudio'
import { canHavePush, mayAskForPush, pushAddress, stopPush } from '../utils/pushAddress'
import type { PhoneToTell, RoomToTellOf } from '../utils/roomNotice/noticeSetting'
import type { NoticeChoice } from '../utils/roomNotice/noticeSign'
import { getBrowserStorage, safeGetItem, safeRemoveItem, safeSetItem } from '../utils/safeStorage'

// Alerts from rooms nobody watches, as this phone chooses them. Each request here may
// wake the database, so there is none that nobody asked for: the choices are loaded when
// the setting is opened, and the address is sent when it is new, or once a day.

export const PUSH_ADDRESS_STORAGE_KEY = 'riselight-push-address-v1'
const SEND_AGAIN_MS = 24 * 3_600_000
/** Leaving the family doesn't wait longer than this for our server. */
export const LEAVE_LIMIT_MS = 5_000

const offered = ref(false)
/** As our server says with each room that is opened. */
export const noteNoticesOffered = (value: boolean): void => { offered.value = value && canHavePush() }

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
/** `known`: our server has an address of this phone. Sends it only if it is another one, or a day has gone by. */
const keepAddress = async (credential: DeviceCredential, mayAsk: boolean, known: boolean): Promise<PhoneToTell> => {
  const found = await pushAddress(mayAsk)
  if (found === 'refused') return 'blocked'
  const sent = lastSent(credential)
  if (!found) return known && sent ? 'ready' : 'unknown'
  const age = Date.now() - (sent?.at ?? 0)
  if (known && sent?.address === found.address && age >= 0 && age < SEND_AGAIN_MS) return 'ready'
  if (!await asked(signal => saveNoticeSetting(credential, found, signal)).catch(() => false)) return 'unknown'
  const { deviceId } = credential
  safeSetItem(getBrowserStorage(), PUSH_ADDRESS_STORAGE_KEY, JSON.stringify({ deviceId, address: found.address, at: Date.now() } satisfies Sent))
  return 'ready'
}

/** When the app opens: the address may have changed. Only on a phone that has chosen alerts, and never with a question. */
export const refreshAddress = async (credential: DeviceCredential): Promise<void> => {
  if (offered.value && lastSent(credential)) await keepAddress(credential, false, true)
}

/** This phone is leaving its family. Never throws: if our server can't forget it now, the phone itself stops taking alerts. */
export const leaveNotices = async (credential: DeviceCredential): Promise<void> => {
  if (!canHavePush() || credential.role === 'monitor') return
  offered.value = false
  safeRemoveItem(getBrowserStorage(), PUSH_ADDRESS_STORAGE_KEY)
  await asked(signal => forgetNoticeSettings(credential, signal), LEAVE_LIMIT_MS)
    .catch(() => asked(stopPush, LEAVE_LIMIT_MS)).catch(() => undefined)
}

export const useNoticesOffered = () => readonly(offered)

/** For the setting while it is open. */
export const useNoticeSettings = (credential: () => DeviceCredential | null) => {
  const settings = shallowRef<NoticeSettings | null>(null)
  const failed = ref(false)
  const phone = ref<PhoneToTell>('checking')
  const saves = reactive(new Map<string, RoomToTellOf['save']>())
  const choices = computed(() => new Map(settings.value?.offered ? settings.value.rooms.map(({ id, choice }) => [id, choice]) : []))
  const wantsAny = (): boolean => [...choices.value.values()].some(choice => choice !== 'off')
  let loads = 0

  const load = async (): Promise<void> => {
    const mine = ++loads
    const from = credential()
    if (!from) return
    failed.value = false
    try {
      const next = await asked(signal => getNoticeSettings(from, signal))
      // A site without this answers with its page.
      if (typeof next.offered !== 'boolean') throw new Error('No settings')
      if (mine !== loads) return
      settings.value = next
      if (!next.offered) offered.value = false
      // Whether alerts get here matters only once some are chosen.
      if (!next.offered || !wantsAny()) return
      const reached = await keepAddress(from, false, next.reachable)
      if (mine === loads) phone.value = reached
    } catch {
      if (mine === loads) failed.value = true
    }
  }

  const choose = async (id: string, choice: NoticeChoice): Promise<boolean> => {
    const from = credential()
    if (!from || saves.get(id) === 'saving') return false
    // What is being loaded may be from before this.
    loads++
    saves.set(id, 'saving')
    try {
      // First, so that the iPad is asked once, for a phone that can be told. With iOS's question, if it was never asked.
      if (choice !== 'off' && !wantsAny()) phone.value = await keepAddress(from, true, settings.value?.offered === true && settings.value.reachable)
      if (!await asked(signal => saveNoticeSetting(from, { nurseryId: id, choice }, signal))) throw new Error('Alerts are off')
      const now = settings.value
      if (now?.offered) settings.value = { ...now, reachable: now.reachable || phone.value === 'ready', rooms: now.rooms.map(room => room.id === id ? { id, choice } : room) }
      saves.delete(id)
      return true
    } catch {
      saves.set(id, 'failed')
      return false
    }
  }

  /** iOS's own question, or, once that was answered, this app's page in Settings. */
  const allow = async (): Promise<void> => {
    const from = credential()
    if (!from) return
    if (!await mayAskForPush()) return void await MonitorAudio.allowNotifications().catch(() => undefined)
    phone.value = await keepAddress(from, true, settings.value?.offered === true && settings.value.reachable)
  }

  return { settings: readonly(settings), failed: readonly(failed), phone: readonly(phone), saves: readonly(saves), choices, load, choose, allow }
}
