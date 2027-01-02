import { onBeforeUnmount, onMounted, readonly, ref, shallowRef, watch } from 'vue'
import type { DeviceCredential, Nursery, NurseryList, PresenceField, PresenceUpdate, RemovedNursery } from '../types/monitor'
import { getNurseries, getNurseryPresence, MonitorApiError, removeNursery, renameNursery } from '../utils/monitorApi'
import type { Staleness } from '../utils/nurseryStatus'
import { createCallGate } from '../utils/callGate'
import { QUARTER_MS, untilSharedMoment } from '../utils/sharedMinute'
import { getBrowserStorage } from '../utils/safeStorage'
import { isPageSeen, onPageSeen } from '../utils/pictureWindow'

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
/** The look that the list is from. They are counted as they begin. */
const answeredLook = ref(0)
// Bumped by forget(), so that nothing is asked, or believed, for a family this phone has left.
let generation = 0
/** Every look at the list goes through this, whoever wants it. */
const gate = createCallGate(20)

/**
 * How often the list is asked for while somebody can see it. Each look is one of the site's monthly function calls.
 * At this pace the server answers most of them without its database (nurseryPass.ts), which one page left open all
 * night would otherwise keep awake. A tap, coming back to the page or a room that changes always asks for everything.
 */
export const REFRESH_MS = 60_000
/**
 * For a family on the home Wi-Fi alone, of which there may be many: while what is on
 * screen plays, straight from its iPad, and so says by itself when it is lost. The
 * list then only tells of rooms that aren't on screen.
 */
export const HOME_REFRESH_MS = 5 * 60_000
/**
 * Likewise, with all of its rooms on screen: nothing to tell but a new name, or that another device
 * joined the family, which mustn't wait for long. Half a minute after each quarter of an hour (sharedMinute.ts).
 */
export const ALL_PLAYING_MS = QUARTER_MS
/** An answer older than this is no longer shown as how things are, at the usual pace. */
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
/** From the last answer, for the next look on the timer. Used once: each answer brings a new one. */
let pass: { text: string; deviceId: string } | null = null
/** When this person's access runs out (a babysitter's), by this phone's clock. */
let accessEndsAt: number | null = null

const stopSlowLook = (): void => {
  if (slowLook) clearTimeout(slowLook)
  slowLook = null
}
const isVisible = (): boolean => typeof document === 'undefined' || isPageSeen()
const cannotCheck = (): void => {
  stopSlowLook()
  // Nobody sees a hidden page: coming back to it starts with "Checking…".
  if (isVisible()) warned = true
  stale.value = true
}
/** Nothing known is current any more, but an answer is on its way. */
const checkingAgain = (): void => {
  if (warned) return
  stale.value = 'checking'
  slowLook ??= setTimeout(cannotCheck, SLOW_LOOK_MS)
}

const heardList = (next: Pick<NurseryList, 'accessEndsInSeconds'>): void => {
  answeredAt = Date.now()
  failures = 0
  warned = false
  refusal.value = null
  stopSlowLook()
  stale.value = false
  if (aging) clearTimeout(aging)
  const age = (): void => {
    if (stale.value === 'checking') return
    // The next look is further away than usual.
    const left = answeredAt + freshFor() - Date.now()
    if (left > 0) aging = setTimeout(age, left)
    else if (watchers.size && lookedAt > answeredAt) cannotCheck()
    else stale.value = true
  }
  aging = setTimeout(age, FRESH_FOR_MS)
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
let confirming: { timer: ReturnType<typeof setTimeout>; done: Promise<void>; end: () => void } | null = null

// Only the server's own refusal: no network, or a server in trouble, says nothing about access.
const isRefusal = (cause: unknown): boolean => cause instanceof MonitorApiError && cause.status === 401

/** All of them, or this doesn't compile: one that is missing in a short answer, like `asleep`, is over. */
const PRESENCE: Record<PresenceField, undefined> = { online: undefined, lastSeenAt: undefined, capture: undefined, asleep: undefined, returning: undefined, arriving: undefined, notices: undefined }
const isPresence = (field: string): boolean => field in PRESENCE
/** A short answer replaces only those fields, by name. Everything else, also what is added later, stays as it was. */
const withPresence = (known: NurseryList, { presence }: PresenceUpdate): NurseryList => ({
  ...known,
  nurseries: known.nurseries.map(room => presence[room.id]
    ? { ...Object.fromEntries(Object.entries(room).filter(([field]) => !isPresence(field))) as Omit<Nursery, PresenceField>, ...presence[room.id] }
    : room)
})

const ask = async (credential: DeviceCredential, current: number, brief: boolean): Promise<void> => {
  const known = brief && list.value && pass?.deviceId === credential.deviceId ? pass.text : null
  // If this fails, the next look asks for everything.
  pass = null
  const next = await (known ? getNurseryPresence(credential, known) : getNurseries(credential))
  if (current !== latestRefresh) return
  if (next.pass) pass = { text: next.pass, deviceId: credential.deviceId }
  heardList(next)
  if ('presence' in next) {
    if (list.value) list.value = withPresence(list.value, next)
    answeredLook.value = current
    return
  }
  // A server from before nurseries answers with something else entirely.
  if (!Array.isArray(next.nurseries)) return
  list.value = next
  answeredLook.value = current
}

/** `confirms`: the second look after a refusal, which is not a failure of its own. `brief`: how the iPads are will do. */
const check = async (
  credential: DeviceCredential, start: <T>(call: () => Promise<T>) => Promise<T>, { confirms = false, brief = false }: { confirms?: boolean; brief?: boolean } = {}
): Promise<void> => {
  const family = generation
  let current = 0
  try {
    await start(async () => {
      if (family !== generation) return
      current = ++latestRefresh
      lookedAt = Date.now()
      schedule()
      await ask(credential, current, brief)
    })
    // Let in after all: the next refusal is a first one again.
    if (family === generation && current === latestRefresh) dropConfirm()
    schedule()
  } catch (cause) {
    if (family === generation) {
      // Only the newest one says how things are.
      if (current === latestRefresh) {
        cannotCheck()
        if (!confirms) failures++
        failedAt = Date.now()
        schedule()
      }
      if (!confirms && isRefusal(cause)) confirmRefusal(credential)
    }
    throw cause
  }
}

const dropConfirm = (): void => {
  if (!confirming) return
  clearTimeout(confirming.timer)
  confirming.end()
  confirming = null
}

const confirmRefusal = (credential: DeviceCredential): void => {
  if (confirming) return
  let end = (): void => undefined
  const done = new Promise<void>(resolve => { end = resolve })
  const timer = setTimeout(() => {
    confirming = null
    check(credential, call => gate.enter(call), { confirms: true }).catch((cause: unknown) => {
      if (isRefusal(cause)) refusal.value = { deviceId: credential.deviceId }
    }).finally(end)
  }, CONFIRM_REFUSAL_MS)
  confirming = { timer, done, end }
}

// Everyone who asks while no look may start shares the next one, so each gets
// an answer from after they asked. It is always for the whole list: a look on
// the timer starts only when it need not wait.
let queued: { credential: DeviceCredential; done: Promise<void> } | null = null
const askSoon = (credential: DeviceCredential | null, brief: boolean): Promise<void> => {
  if (!credential) return Promise.resolve()
  if (queued) {
    if (queued.credential.deviceId === credential.deviceId) return queued.done
  } else if (!gate.wait('event')) return check(credential, gate.run, { brief })
  const mine = { credential, done: Promise.resolve() }
  mine.done = check(credential, call => gate.enter(() => {
    if (queued === mine) queued = null
    return call()
  }))
  queued = mine
  return mine.done
}
const refresh = (credential: DeviceCredential | null): Promise<void> => askSoon(credential, false)
/** For somebody's own tap: waits only for a look already under way, which may be from before it. */
const refreshNow = async (credential: DeviceCredential | null): Promise<void> => {
  if (credential) await check(credential, call => gate.enter(call, 'tap'))
}

export type Access = 'allowed' | 'refused' | 'unsure' | 'unknown'
/** Whether this phone is still let in. A first refusal is checked again before it counts. 'unknown': no answer. 'unsure': refused once, and then no answer. */
const lookForAccess = async (credential: DeviceCredential, afresh: boolean): Promise<Access> => {
  const known = afresh ? refusal.value : null
  const isOut = (): boolean => refusal.value !== known && refusal.value?.deviceId === credential.deviceId
  try {
    await refreshNow(credential)
    return 'allowed'
  } catch (cause) {
    if (!isRefusal(cause)) return 'unknown'
  }
  if (!isOut()) await confirming?.done
  return isOut() ? 'refused' : stale.value ? 'unsure' : 'allowed'
}
let lookingForAccess: { deviceId: string; afresh: boolean; done: Promise<Access> } | null = null
/**
 * Whoever asks while one is under way shares it: on a slow connection, starting over each time would never get to the end.
 * `afresh`, before a link is given up: earlier refusals don't count, as the family may have let this phone in again since.
 */
const checkAccess = (credential: DeviceCredential, { afresh = false } = {}): Promise<Access> => {
  if (lookingForAccess && lookingForAccess.deviceId === credential.deviceId && (lookingForAccess.afresh || !afresh)) return lookingForAccess.done
  const mine = { deviceId: credential.deviceId, afresh, done: lookForAccess(credential, afresh).finally(() => { if (lookingForAccess === mine) lookingForAccess = null }) }
  lookingForAccess = mine
  return mine.done
}

const rename = async (id: string, displayName: string, credential: DeviceCredential): Promise<void> => {
  await renameNursery(id, displayName, credential)
  await refreshNow(credential)
}

/** Whoever is watching it is told by useMonitorViewer, once the list no longer has it. */
const remove = async (id: string, credential: DeviceCredential): Promise<RemovedNursery> => {
  const result = await removeNursery(id, credential)
  await refreshNow(credential).catch(() => undefined)
  return result
}

/** Drops everything about this family, for when this device leaves it. `moved`: to one another tab joined, whose choice of room stays. */
const forget = (moved = false): void => {
  latestRefresh++
  generation++
  queued = null
  lookingForAccess = null
  gate.reset()
  list.value = null
  pass = null
  stale.value = false
  refusal.value = null
  accessEndsAt = null
  failures = 0
  warned = false
  stopSlowLook()
  if (aging) clearTimeout(aging)
  aging = null
  if (confirming) {
    clearTimeout(confirming.timer)
    confirming.end()
  }
  confirming = null
  if (moved) return
  try {
    getBrowserStorage()?.removeItem(NURSERY_CHOICE_STORAGE_KEY)
  } catch {
    // Nothing stored, or storage is blocked.
  }
}

export const useNurseries = () => ({ list: readonly(list), stale: readonly(stale), refusal: readonly(refusal), answeredLook: readonly(answeredLook), looks: () => latestRefresh, refresh, refreshNow, checkAccess, rename, remove, forget })

// One timer for every component that shows the list, however many are on screen.
interface Watcher {
  credential: () => DeviceCredential | null
  /** How often it needs the list, or null while it doesn't. */
  every: () => number | null
}
const watchers = new Set<Watcher>()
let stopSeen: (() => void) | null = null
let timer: ReturnType<typeof setTimeout> | null = null
let lookedAt = 0

/** How often somebody on screen needs the list now, or null while nobody does. */
const pace = (): number | null => {
  const wanted = [...watchers].map(watcher => watcher.every()).filter(every => every !== null)
  return wanted.length ? Math.min(...wanted) : null
}
const freshFor = (): number => {
  const every = Math.max(REFRESH_MS, pace() ?? 0)
  return (every >= ALL_PLAYING_MS ? every * 5 / 4 : every) + FRESH_FOR_MS - REFRESH_MS
}

const credentialOf = (): DeviceCredential | null => [...watchers].map(watcher => watcher.credential()).find(Boolean) ?? null

/** `brief`: nothing but time has passed. */
const look = (onTimer = false, brief = false): void => {
  // Timers stand still while a phone sleeps, so the answer may have aged unnoticed.
  if (list.value && Date.now() - answeredAt >= freshFor()) {
    if (onTimer && lookedAt > answeredAt) cannotCheck()
    else checkingAgain()
  }
  // Best effort: the connection itself says when a room is gone.
  void askSoon(credentialOf(), brief).catch(() => undefined)
}

/** A timer may be this early. */
const EARLY_MS = 5_000
/** From the last look to the shared moment after it. */
const untilTheQuarter = (now: number): number => {
  // Something is wrong: don't leave it at that for so long.
  if (failures) return HOME_REFRESH_MS
  const first = (now - lookedAt + untilSharedMoment(ALL_PLAYING_MS)) % ALL_PLAYING_MS
  return first < EARLY_MS ? first + ALL_PLAYING_MS : first
}

const schedule = (): void => {
  if (timer) clearTimeout(timer)
  timer = null
  const every = pace()
  if (every === null || !credentialOf() || !isVisible()) return
  const now = Date.now()
  const usual = every >= ALL_PLAYING_MS ? untilTheQuarter(now) : every
  // The last look has failed, and none has started since.
  const retry = failures === 1 && failedAt >= lookedAt
  const next = retry ? Math.min(lookedAt + usual, failedAt + RETRY_MS)
    : lookedAt + (failures > 1 ? Math.max(usual, REFRESH_MS) : usual)
  // Asked for the moment access runs out too, so that it ends then and not up to a minute later.
  const ends = accessEndsAt !== null && accessEndsAt > lookedAt && accessEndsAt < next
  // The clock was set back: don't wait for it to catch up.
  const due = lookedAt > now ? now : ends ? accessEndsAt! : next
  // Whatever the above says, the gate decides how soon that can be.
  timer = setTimeout(() => {
    if (gate.wait(ends ? 'event' : 'timer')) schedule()
    // Somebody who needs it sooner than usual is changing something, like adding an iPad.
    else look(true, !ends && usual >= REFRESH_MS)
  }, Math.max(due - now, gate.wait(ends ? 'event' : 'timer')))
}

const onVisibility = (): void => {
  if (isVisible()) {
    gate.show()
    look()
  } else {
    gate.hide()
    stopSlowLook()
  }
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
    if (!watchers.size) stopSeen = onPageSeen(onVisibility)
    watchers.add(watcher)
    if (isVisible()) look()
    schedule()
  })
  watch([every, () => Boolean(credential())], () => { if (watchers.has(watcher)) schedule() })
  onBeforeUnmount(() => {
    watchers.delete(watcher)
    if (!watchers.size) stopSeen?.()
    schedule()
  })
  return () => { if (watchers.has(watcher) && isVisible()) look() }
}
