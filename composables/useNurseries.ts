import { readonly, ref, shallowRef } from 'vue'
import type { DeviceCredential, Nursery, NurseryList, RemovedNursery } from '../types/monitor'
import { getNurseries, MonitorApiError, removeNursery, renameNursery } from '../utils/monitorApi'
import { getBrowserStorage } from '../utils/safeStorage'

// The family's nurseries, and which one this phone last chose. Which room is
// actually playing belongs to each viewer (useMonitorViewer), not here, so
// more than one viewer can share this list.

export type NurseryChoice = Pick<Nursery, 'id' | 'displayName'>

export const NURSERY_CHOICE_STORAGE_KEY = 'riselight-monitor-nursery-v1'

const list = ref<NurseryList | null>(null)
/** The last look failed, so on or off may have changed since. */
const stale = ref(false)
/** The server refused this device twice in a row. A new object each time. Its viewers act on it (useMonitorViewer). */
const refusal = shallowRef<{ readonly deviceId: string } | null>(null)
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

/** How long after a refusal to ask once more: a single one may be a passing fault. */
export const CONFIRM_REFUSAL_MS = 5_000
let confirming: ReturnType<typeof setTimeout> | null = null

// Only the server's own refusal: no network, or a server in trouble, says nothing about access.
const isRefusal = (cause: unknown): boolean => cause instanceof MonitorApiError && cause.status === 401

const ask = async (credential: DeviceCredential): Promise<void> => {
  const current = ++latestRefresh
  const next = await getNurseries(credential).catch(cause => {
    if (current === latestRefresh) stale.value = true
    throw cause
  })
  if (current === latestRefresh) stale.value = false
  // A server from before nurseries answers with something else entirely.
  if (current === latestRefresh && Array.isArray(next.nurseries)) list.value = next
}

const confirmRefusal = (credential: DeviceCredential): void => {
  confirming ??= setTimeout(() => {
    confirming = null
    ask(credential).catch((cause: unknown) => {
      if (isRefusal(cause)) refusal.value = { deviceId: credential.deviceId }
    })
  }, CONFIRM_REFUSAL_MS)
}

const refresh = async (credential: DeviceCredential | null): Promise<void> => {
  if (!credential) return
  try {
    await ask(credential)
  } catch (cause) {
    if (isRefusal(cause)) confirmRefusal(credential)
    throw cause
  }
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
  stale.value = false
  refusal.value = null
  if (confirming) clearTimeout(confirming)
  confirming = null
  try {
    getBrowserStorage()?.removeItem(NURSERY_CHOICE_STORAGE_KEY)
  } catch {
    // Nothing stored, or storage is blocked.
  }
}

export const useNurseries = () => ({ list: readonly(list), stale: readonly(stale), refusal: readonly(refusal), refresh, rename, remove, forget })
