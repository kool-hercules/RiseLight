import { onBeforeUnmount, onMounted, readonly, ref, shallowRef, watch } from 'vue'
import type { DeviceCredential, Nursery, NurseryList, RemovedNursery } from '../types/monitor'
import { getNurseries, MonitorApiError, removeNursery, renameNursery } from '../utils/monitorApi'
import type { Staleness } from '../utils/nurseryStatus'
import { getBrowserStorage } from '../utils/safeStorage'

// The family's nurseries, and which one this phone last chose. Which room is
// actually playing belongs to each viewer (useMonitorViewer), not here, so
// more than one viewer can share this list.

export type NurseryChoice = Pick<Nursery, 'id' | 'displayName'>

export const NURSERY_CHOICE_STORAGE_KEY = 'riselight-monitor-nursery-v1'

const list = ref<NurseryList | null>(null)
/**
 * The last look failed or is too long ago, so on or off may have changed since.
 * 'checking' while the first look after a pause is on its way.
 */
const stale = ref<Staleness>(false)
/** The server refused this device twice in a row. A new object each time. Its viewers act on it (useMonitorViewer). */
const refusal = shallowRef<{ readonly deviceId: string } | null>(null)
let latestRefresh = 0

/** How often the list is asked for while somebody can see it. Each look is one of the site's monthly function calls. */
export const REFRESH_MS = 60_000
/** An answer older than this is no longer shown as how things are. */
export const FRESH_FOR_MS = 90_000
/** After a failed look, ask again this soon, once. If that fails too, it is back to the usual pace. */
export const RETRY_MS = 30_000
/** A look that takes longer than this is no longer just "Checking…". */
export const SLOW_LOOK_MS = 10_000
let answeredAt = 0
let failures = 0
let failedAt = 0
/** It has said that it can't check, and says so until there is an answer. */
let warned = false
let slowLook: ReturnType<typeof setTimeout> | null = null
let aging: ReturnType<typeof setTimeout> | null = null
/** When this person's access runs out (a babysitter's), by this phone's clock. */
let accessEndsAt: number | null = null

const stopSlowLook = (): void => {
  if (slowLook) clearTimeout(slowLook)
  slowLook = null
}
const cannotCheck = (): void => {
  stopSlowLook()
  warned = true
  stale.value = true
}
/** Nothing known is current any more, but an answer is on its way. */
const checkingAgain = (): void => {
  if (warned) return
  stale.value = 'checking'
  slowLook ??= setTimeout(cannotCheck, SLOW_LOOK_MS)
}

const heardList = (next: NurseryList): void => {
  answeredAt = Date.now()
  failures = 0
  warned = false
  stopSlowLook()
  stale.value = false
  if (aging) clearTimeout(aging)
  aging = setTimeout(() => {
    if (stale.value === 'checking') return
    // Nobody sees a hidden page: coming back to it starts with "Checking…".
    if (watchers.size && document.visibilityState === 'visible' && lookedAt > answeredAt) cannotCheck()
    else stale.value = true
  }, FRESH_FOR_MS)
  accessEndsAt = typeof next.accessEndsInSeconds === 'number' ? answeredAt + Math.max(1, next.accessEndsInSeconds) * 1000 : null
  schedule()
}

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
    if (current === latestRefresh) cannotCheck()
    throw cause
  })
  if (current === latestRefresh) heardList(next)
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
    failures++
    failedAt = Date.now()
    schedule()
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
  accessEndsAt = null
  failures = 0
  warned = false
  stopSlowLook()
  if (aging) clearTimeout(aging)
  aging = null
  if (confirming) clearTimeout(confirming)
  confirming = null
  try {
    getBrowserStorage()?.removeItem(NURSERY_CHOICE_STORAGE_KEY)
  } catch {
    // Nothing stored, or storage is blocked.
  }
}

export const useNurseries = () => ({ list: readonly(list), stale: readonly(stale), refusal: readonly(refusal), refresh, rename, remove, forget })

// One timer for every component that shows the list, however many are on screen.
interface Watcher {
  credential: () => DeviceCredential | null
  /** How often it needs the list, or null while it doesn't. */
  every: () => number | null
}
const watchers = new Set<Watcher>()
let timer: ReturnType<typeof setTimeout> | null = null
let lookedAt = 0

const look = (onTimer = false): void => {
  const unanswered = lookedAt > answeredAt
  lookedAt = Date.now()
  // Timers stand still while a phone sleeps, so the answer may have aged unnoticed.
  if (list.value && lookedAt - answeredAt >= FRESH_FOR_MS) {
    if (onTimer && unanswered) cannotCheck()
    else checkingAgain()
  }
  const credential = [...watchers].map(watcher => watcher.credential()).find(Boolean) ?? null
  // Best effort: the connection itself says when a room is gone.
  void refresh(credential).catch(() => undefined)
  schedule()
}

const schedule = (): void => {
  if (timer) clearTimeout(timer)
  timer = null
  const wanted = [...watchers].map(watcher => watcher.every()).filter(every => every !== null)
  if (!wanted.length || document.visibilityState !== 'visible') return
  const usual = Math.min(...wanted)
  const now = Date.now()
  // Asked for the moment access runs out too, so that it ends then and not up to a minute later.
  const ends = accessEndsAt !== null && accessEndsAt > lookedAt ? accessEndsAt : Infinity
  // The clock was set back: don't wait for it to catch up.
  const next = failures === 1 ? Math.min(lookedAt + usual, failedAt + RETRY_MS)
    : lookedAt + (failures ? Math.max(usual, REFRESH_MS) : usual)
  const due = lookedAt > now ? now : Math.min(next, ends)
  timer = setTimeout(() => look(true), Math.max(0, due - now))
}

const onVisibility = (): void => {
  if (document.visibilityState === 'visible') return look()
  stopSlowLook()
  schedule()
}

/**
 * Keeps the list fresh while the calling component is on screen and the page
 * is visible: at once, on coming back to the page, and every `every()`
 * milliseconds. Returns a function that asks now.
 */
export const useNurseriesRefresh = (
  credential: () => DeviceCredential | null,
  every: () => number | null = () => REFRESH_MS
): (() => void) => {
  const watcher: Watcher = { credential, every }
  onMounted(() => {
    if (!watchers.size) document.addEventListener('visibilitychange', onVisibility)
    watchers.add(watcher)
    if (document.visibilityState === 'visible') look()
  })
  watch(every, () => { if (watchers.has(watcher)) schedule() })
  onBeforeUnmount(() => {
    watchers.delete(watcher)
    if (!watchers.size) document.removeEventListener('visibilitychange', onVisibility)
    schedule()
  })
  return () => { if (watchers.has(watcher) && document.visibilityState === 'visible') look() }
}
