import { computed, readonly, ref } from 'vue'
import type { DeviceCredential } from '../types/monitor'
import { NURSERY_NAME_TAKEN } from '../types/monitor'
import { getNurseries, getNurseryClaimState, MonitorApiError, nameNursery, renameNursery } from '../utils/monitorApi'
import { isUnnamedNursery, suggestNurseryName } from '../utils/nurseryNames'
import type { NurseryNews } from '../utils/nurseryNews'
import { getBrowserStorage, safeGetItem, safeRemoveItem, safeSetItem } from '../utils/safeStorage'
import { useMonitorCredential } from './useMonitorCredential'

// Which nursery this device is, for its own screen. The server has the name;
// the copy kept here is for showing it before (or without) a connection.

const STORAGE_KEY = 'riselight-nursery-name-v1'
/** How long "Which iPad is this?" keeps the name large. */
export const IDENTIFY_MS = 10_000
const NAME_TRIES = 5

interface Stored { monitorId: string; name: string; /** It has had its own name, so "Nursery" is now somebody's choice. */ named: boolean }

const stored = ref<Stored | null>(null)
const identifying = ref(false)
let identifyTimer: ReturnType<typeof setTimeout> | null = null
let naming = false

const own = (): DeviceCredential | null => {
  const credential = useMonitorCredential().credential.value as DeviceCredential | null
  return credential?.role === 'monitor' ? credential : null
}

const read = (): Stored | null => {
  if (stored.value) return stored.value
  try {
    const value = JSON.parse(safeGetItem(getBrowserStorage(), STORAGE_KEY) ?? 'null') as Partial<Stored> | null
    if (typeof value?.monitorId === 'string' && typeof value.name === 'string') {
      stored.value = { monitorId: value.monitorId, name: value.name, named: value.named === true }
    }
  } catch {
    // Not ours, or damaged: the server has the name.
  }
  return stored.value
}

const remember = (monitorId: string, name: string, named: boolean): void => {
  stored.value = { monitorId, name, named }
  safeSetItem(getBrowserStorage(), STORAGE_KEY, JSON.stringify(stored.value))
}

const name = computed(() => {
  const credential = own()
  const known = read()
  return credential && known?.monitorId === credential.monitorId ? known.name : null
})

/** Throws what the server said, such as that another nursery has the name. */
const rename = async (next: string): Promise<void> => {
  const credential = own()
  if (!credential) return
  const { nursery } = await renameNursery(credential.monitorId, next, credential)
  remember(credential.monitorId, nursery.displayName, true)
}

// A nursery from before they had names is still called "Nursery": give it one
// of its own, once. Best effort; the next connection tries again. The server
// has the last word on whether that name was somebody's choice.
const nameItself = async (credential: DeviceCredential): Promise<void> => {
  if (naming) return
  naming = true
  try {
    for (let attempt = 0; attempt < NAME_TRIES; attempt++) {
      try {
        const { nursery } = await nameNursery(credential.monitorId, suggestNurseryName(), credential)
        return remember(credential.monitorId, nursery.displayName, true)
      } catch (cause) {
        if (!(cause instanceof MonitorApiError && cause.message === NURSERY_NAME_TAKEN)) return
      }
    }
  } finally {
    naming = false
  }
}

// The phone confirmed while no page here was looking (a reload in between), so
// the server has this device in another family than what is stored. With the
// join on screen, useNurserySetUp.ts does this and says so.
let joinOnScreen = false
let following = false
const setJoinOnScreen = (value: boolean): void => { joinOnScreen = value }
const follow = async (credential: DeviceCredential): Promise<void> => {
  if (joinOnScreen || following) return
  following = true
  try {
    const { householdId, nursery } = await getNurseryClaimState(credential)
    if (joinOnScreen || own()?.deviceId !== credential.deviceId) return
    if (nursery.id === credential.monitorId && householdId === credential.householdId) return
    await useMonitorCredential().save({ ...credential, householdId, monitorId: nursery.id })
    setUnfinished(false)
    heard(nursery, true)
  } catch {
    // The next connection tries again.
  } finally {
    following = false
  }
}

/** Whether a phone confirmed a join that no page here has heard of. */
const catchUp = async (): Promise<void> => {
  const credential = own()
  if (credential) await follow(credential)
}

/** The server said what this nursery is called. `moved`: this device has just joined a room that has its name already. */
const heard = (nursery: { id: string; displayName: string }, moved = false): void => {
  const credential = own()
  if (!credential) return
  // Joining can keep the room and change only its family, which this can't show.
  if (credential.monitorId !== nursery.id || unfinished.value) void follow(credential)
  if (credential.monitorId !== nursery.id) return
  const known = read()
  const named = moved || (known?.monitorId === nursery.id && known.named) || !isUnnamedNursery(nursery.displayName)
  remember(nursery.id, nursery.displayName, named)
  if (!named) void nameItself(credential)
}

/** Something was announced in this nursery's live room. */
const announced = (news: NurseryNews): void => {
  const credential = own()
  if (!credential) return
  heard({ id: credential.monitorId, displayName: news.displayName })
  if (!news.identify) return
  if (identifyTimer) clearTimeout(identifyTimer)
  identifying.value = true
  identifyTimer = setTimeout(() => {
    identifying.value = false
    identifyTimer = null
  }, IDENTIFY_MS)
}

// A device needs a nursery of its own to show a code. Until it has joined a
// family, or a phone has started one with it, it is not set up, and the same
// one is used for the next try.
const UNFINISHED_KEY = 'riselight-nursery-unfinished-v1'
const unfinishedDevice = ref<string | null>(null)
let unfinishedRead = false
const unfinished = computed(() => {
  if (!unfinishedRead) {
    unfinishedRead = true
    unfinishedDevice.value = safeGetItem(getBrowserStorage(), UNFINISHED_KEY)
  }
  const credential = own()
  return credential !== null && credential.deviceId === unfinishedDevice.value
})
/**
 * Said before that identity is saved: from the moment it is, a page that is
 * closed or reloaded must not take it for a nursery. Returns how to take it back.
 */
const beginUnfinished = (deviceId: string): (() => void) => {
  const before = safeGetItem(getBrowserStorage(), UNFINISHED_KEY)
  markUnfinished(deviceId)
  return () => markUnfinished(before)
}
/** Another tab may have finished it, or started it, since this one looked. */
const recheckUnfinished = (): void => {
  unfinishedRead = true
  unfinishedDevice.value = safeGetItem(getBrowserStorage(), UNFINISHED_KEY)
}
const setUnfinished = (value: boolean): void => markUnfinished(value ? own()?.deviceId ?? null : null)
const markUnfinished = (deviceId: string | null): void => {
  unfinishedRead = true
  unfinishedDevice.value = deviceId
  if (unfinishedDevice.value) safeSetItem(getBrowserStorage(), UNFINISHED_KEY, unfinishedDevice.value)
  else safeRemoveItem(getBrowserStorage(), UNFINISHED_KEY)
}

const refresh = async (): Promise<void> => {
  const credential = own()
  if (!credential) return
  const list = await getNurseries(credential).catch(() => null)
  const nursery = list?.nurseries?.find(item => item.id === credential.monitorId)
  if (nursery) heard(nursery)
}

export const useNurseryIdentity = () => ({ name, identifying: readonly(identifying), rename, heard, announced, refresh, unfinished, setUnfinished, beginUnfinished, recheckUnfinished, setJoinOnScreen, catchUp })
