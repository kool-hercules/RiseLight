import { readonly, ref } from 'vue'
import type { DeviceCredential, Nursery, NurseryList, RemovedNursery } from '../types/monitor'
import { getNurseries, MonitorApiError, removeNursery, renameNursery } from '../utils/monitorApi'
import { getBrowserStorage } from '../utils/safeStorage'

// The family's nurseries, and which one this phone last chose. Which room is
// actually playing belongs to each viewer (useMonitorViewer), not here, so
// more than one viewer can share this list.

export type NurseryChoice = Pick<Nursery, 'id' | 'displayName'>

export const NURSERY_CHOICE_STORAGE_KEY = 'riselight-monitor-nursery-v1'

const list = ref<NurseryList | null>(null)
/** The device the server no longer knows, as the list was told. Every viewer using it stops (useMonitorViewer). */
const refusedDevice = ref<string | null>(null)
let latestRefresh = 0

/** The room this device chose, or null for its home nursery. A choice made under an earlier pairing doesn't count. */
export const readNurseryChoice = (deviceId: string): NurseryChoice | null => {
  try {
    const stored = JSON.parse(getBrowserStorage()?.getItem(NURSERY_CHOICE_STORAGE_KEY) ?? 'null') as
      Partial<NurseryChoice & { deviceId: string }> | null
    return stored?.deviceId === deviceId && typeof stored.id === 'string' && typeof stored.displayName === 'string'
      ? { id: stored.id, displayName: stored.displayName }
      : null
  } catch {
    return null
  }
}

export const writeNurseryChoice = (deviceId: string, choice: NurseryChoice): void => {
  try {
    getBrowserStorage()?.setItem(NURSERY_CHOICE_STORAGE_KEY, JSON.stringify({ deviceId, id: choice.id, displayName: choice.displayName }))
  } catch {
    // Private mode or a full quota: the choice lasts until reload.
  }
}

/**
 * The chosen room was removed. Its name replaces the choice, so that opening the
 * monitor again says so instead of quietly showing another room, until the
 * parent picks one.
 */
export const writeRemovedNursery = (deviceId: string, name: string | null): void => {
  try {
    getBrowserStorage()?.setItem(NURSERY_CHOICE_STORAGE_KEY, JSON.stringify({ deviceId, removed: name ?? '' }))
  } catch {
    // Private mode or a full quota.
  }
}

/** What the chosen room was called, if it was removed and no other was picked since. */
export const readRemovedNursery = (deviceId: string): { name: string | null } | null => {
  try {
    const stored = JSON.parse(getBrowserStorage()?.getItem(NURSERY_CHOICE_STORAGE_KEY) ?? 'null') as
      { deviceId?: unknown; removed?: unknown } | null
    return stored?.deviceId === deviceId && typeof stored.removed === 'string' ? { name: stored.removed || null } : null
  } catch {
    return null
  }
}

const refresh = async (credential: DeviceCredential | null): Promise<void> => {
  if (!credential) return
  const current = ++latestRefresh
  const next = await getNurseries(credential).catch((cause: unknown) => {
    // Only the server's own refusal: no network, or a server in trouble, says nothing about access.
    if (cause instanceof MonitorApiError && cause.status === 401) refusedDevice.value = credential.deviceId
    throw cause
  })
  // A server from before nurseries answers with something else entirely.
  if (current === latestRefresh && Array.isArray(next.nurseries)) list.value = next
}

const rename = async (id: string, displayName: string, credential: DeviceCredential): Promise<void> => {
  await renameNursery(id, displayName, credential)
  await refresh(credential)
}

/** Whoever is watching it is told by useMonitorViewer, once the list no longer has it. */
const remove = async (id: string, credential: DeviceCredential): Promise<RemovedNursery> => {
  const result = await removeNursery(id, credential)
  await refresh(credential).catch(() => undefined)
  return result
}

/** Drops everything about this family, for when this device leaves it. */
const forget = (): void => {
  latestRefresh++
  list.value = null
  refusedDevice.value = null
  try {
    getBrowserStorage()?.removeItem(NURSERY_CHOICE_STORAGE_KEY)
  } catch {
    // Nothing stored, or storage is blocked.
  }
}

export const useNurseries = () => ({ list: readonly(list), refusedDevice: readonly(refusedDevice), refresh, rename, remove, forget })
