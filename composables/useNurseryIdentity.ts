import { computed, readonly, ref } from 'vue'
import type { DeviceCredential } from '../types/monitor'
import { NURSERY_NAME_TAKEN } from '../types/monitor'
import { getNurseries, MonitorApiError, renameNursery } from '../utils/monitorApi'
import { isUnnamedNursery, suggestNurseryName } from '../utils/nurseryNames'
import type { NurseryNews } from '../utils/nurseryNews'
import { getBrowserStorage, safeGetItem, safeSetItem } from '../utils/safeStorage'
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
// of its own, once. Best effort; the next connection tries again.
const nameItself = async (credential: DeviceCredential): Promise<void> => {
  if (naming) return
  naming = true
  try {
    for (let attempt = 0; attempt < NAME_TRIES; attempt++) {
      try {
        const { nursery } = await renameNursery(credential.monitorId, suggestNurseryName(), credential)
        return remember(credential.monitorId, nursery.displayName, true)
      } catch (cause) {
        if (!(cause instanceof MonitorApiError && cause.message === NURSERY_NAME_TAKEN)) return
      }
    }
  } finally {
    naming = false
  }
}

/** The server said what this nursery is called. */
const heard = (nursery: { id: string; displayName: string }): void => {
  const credential = own()
  if (!credential || credential.monitorId !== nursery.id) return
  const known = read()
  const named = (known?.monitorId === nursery.id && known.named) || !isUnnamedNursery(nursery.displayName)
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

const refresh = async (): Promise<void> => {
  const credential = own()
  if (!credential) return
  const list = await getNurseries(credential).catch(() => null)
  const nursery = list?.nurseries?.find(item => item.id === credential.monitorId)
  if (nursery) heard(nursery)
}

export const useNurseryIdentity = () => ({ name, identifying: readonly(identifying), rename, heard, announced, refresh })
