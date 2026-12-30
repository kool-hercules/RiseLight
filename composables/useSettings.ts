import { readonly, ref, watch } from 'vue'
import type { AmbientSoundId, DaySchedule, PictureChoice, Settings } from '../types'
import {
  createDefaultSettings,
  isValidAmbientSound,
  isValidAwakeHold,
  isValidBedtime,
  isValidBrightness,
  isValidColor,
  isValidDaySchedule,
  isValidDuration,
  isValidOkayTime,
  isValidNapMinutes,
  isValidSceneStyle,
  isValidSleepTimer,
  isValidWindDown,
  normalizeWakeTime,
  parseSettingsJson,
  readStoredSettings,
  saveSettingsToStorage,
  serializeSettings,
  SETTINGS_STORAGE_KEY
} from '../utils/settings'
import { canRead, getBrowserStorage, type StorageLike } from '../utils/safeStorage'

// RiseLight is client-only, so a module singleton is the smallest shared store.
// Every consumer receives this same ref and mutations stay behind this API.
const settingsState = ref<Settings>(createDefaultSettings())
const isSettingsOpen = ref(false)
const sharedSettings = readonly(settingsState)
// True when storage exists but the last write was rejected (private mode / full
// quota) so the UI can warn that customizations may not survive a reload.
const saveFailed = ref(false)
// True when storage holds settings from a newer RiseLight (an older cached
// bundle running after an update). This session runs on defaults and doesn't
// write, so the newer data is still there when the newer bundle loads again,
// until the parent deliberately resets or imports, which replaces it.
const newerSettingsStored = ref(false)
// True while storage gives no answer. What is stored is unknown then, not
// missing: this session runs on defaults, saves nothing, and keeps asking. The
// answer replaces the defaults, but nothing that was changed here meanwhile.
const settingsUnread = ref(false)
/** What was changed here since storage last answered: each single value, as `brightness.night` or `schedule.3.bedtime`. */
const changedUnread = new Set<string>()
let unreadBefore: Settings | null = null
/** Somebody switched the monitor off here, as opposed to nothing readable being stored about it. */
const monitorSwitchedOff = ref(false)
let hasInitialized = false
/** What storage held when this page last read or wrote it, and what that says. */
let lastStored: { raw: string | null; settings: Settings } | null = null
let saveTimer: ReturnType<typeof setTimeout> | null = null

const SAVE_DEBOUNCE_MS = 150
const READ_AGAIN_MS = 1_000
const SAVE_AGAIN_MS = 5_000

const saveSettings = (): boolean => {
  if (newerSettingsStored.value) {
    return false
  }

  const storage = getBrowserStorage()
  // Not read yet: loadSettings() saves what was changed here once it is.
  if (settingsUnread.value) {
    saveFailed.value = true
    return false
  }

  // It couldn't be saved for a while, in which another tab may have saved.
  if (storage && saveFailed.value && !takeInOthers(storage)) return false
  const ok = storage !== null && saveSettingsToStorage(storage, settingsState.value)
  if (ok) {
    noteStored(storage, settingsState.value)
    unreadBefore = null
    changedUnread.clear()
  } else noteChanges()
  saveFailed.value = !ok
  // Storage may come back, and nobody may be here to change anything again.
  if (!ok) scheduleSave(SAVE_AGAIN_MS)
  return ok
}

// Slider drags emit a burst of mutations; debounce so we serialize and hit
// localStorage once the value settles instead of on every intermediate step.
const scheduleSave = (after = SAVE_DEBOUNCE_MS): void => {
  if (saveTimer) {
    clearTimeout(saveTimer)
  }

  saveTimer = setTimeout(() => {
    saveTimer = null
    saveSettings()
  }, after)
}

// Write a pending debounced save now. Called when the page is hidden or torn
// down, so an edit made in the last 150 ms is not lost to a closed tab, an app
// switch, or iOS killing a backgrounded PWA.
const flushPendingSave = (): void => {
  if (!saveTimer) {
    return
  }
  clearTimeout(saveTimer)
  saveTimer = null
  saveSettings()
}

const handleVisibilityChange = (): void => {
  if (document.visibilityState === 'hidden') {
    flushPendingSave()
  }
}

let lifecycleListenersAttached = false

const attachLifecycleListeners = (): void => {
  if (lifecycleListenersAttached || typeof window === 'undefined') {
    return
  }
  lifecycleListenersAttached = true
  window.addEventListener('pagehide', flushPendingSave)
  document.addEventListener('visibilitychange', handleVisibilityChange)
}

const copyOf = (settings: Settings): Settings => JSON.parse(JSON.stringify(settings)) as Settings
type Branch = Record<string, unknown>
const isBranch = (value: unknown): value is Branch => typeof value === 'object' && value !== null
const valuesIn = (value: unknown, path = ''): [string, unknown][] => isBranch(value)
  ? Object.entries(value).flatMap(([key, inner]) => valuesIn(inner, path ? `${path}.${key}` : key))
  : [[path, value]]
const withValue = (value: unknown, [key, ...rest]: string[], next: unknown): unknown => {
  if (key === undefined) return next
  const copy = (Array.isArray(value) ? [...value] : { ...(value as Branch) }) as Branch
  copy[key] = withValue(copy[key], rest, next)
  return copy
}
const withChanges = (found: Settings): Settings => valuesIn(settingsState.value).filter(([path]) => changedUnread.has(path))
  .reduce((all, [path, value]) => withValue(all, path.split('.'), value) as Settings, found)
/** Chosen here, also where that is what the defaults say already. */
const keepChosen = (part: Partial<Settings>): void => {
  if (unreadBefore) for (const [path] of valuesIn(part)) changedUnread.add(path)
}

const rawIn = (storage: StorageLike): string | null | undefined => {
  try {
    return storage.getItem(SETTINGS_STORAGE_KEY)
  } catch {
    return undefined
  }
}
const noteStored = (storage: StorageLike | null, settings: Settings): void => {
  const raw = storage ? rawIn(storage) : undefined
  lastStored = raw === undefined ? null : { raw, settings: copyOf(settings) }
}
/** From here on every choice counts, also one that is back to what it was. */
const noteChanges = (): void => {
  if (unreadBefore || !lastStored) return
  const before = new Map(valuesIn(lastStored.settings))
  for (const [path, value] of valuesIn(settingsState.value)) if (value !== before.get(path)) changedUnread.add(path)
  unreadBefore = copyOf(settingsState.value)
}
/** Puts what was changed here on top of what another tab has saved since. False if that is a newer version's, which stays. */
const takeInOthers = (storage: StorageLike): boolean => {
  const raw = rawIn(storage)
  if (!raw || !lastStored || raw === lastStored.raw) return true
  const { settings: found, status, monitorOff } = readStoredSettings(storage)
  if (status === 'newer') {
    newerSettingsStored.value = true
    saveFailed.value = false
    return false
  }
  if (status !== 'stored') return true
  noteChanges()
  const merged = withChanges(found)
  if (!changedUnread.has('monitorEnabled')) monitorSwitchedOff.value = monitorOff
  // Theirs is not a change made here.
  unreadBefore = copyOf(merged)
  settingsState.value = merged
  lastStored = { raw, settings: copyOf(found) }
  return true
}

const readAgain = (): void => {
  setTimeout(() => {
    if (!settingsUnread.value) return
    if (canRead(getBrowserStorage(), SETTINGS_STORAGE_KEY)) loadSettings()
    else readAgain()
  }, READ_AGAIN_MS)
}

const loadSettings = (): void => {
  const storage = getBrowserStorage()
  const { settings: found, status, monitorOff } = readStoredSettings(storage)
  if (status === 'unavailable') {
    // Only the first time: what is here since then may have been changed by somebody.
    if (!hasInitialized) {
      settingsState.value = found
      unreadBefore = copyOf(found)
      settingsUnread.value = true
    }
    if (settingsUnread.value) readAgain()
  } else {
    newerSettingsStored.value = status === 'newer'
    if (newerSettingsStored.value) {
      console.warn('RiseLight: stored settings are from a newer version; using defaults without saving over them.')
    }
    const here = settingsState.value
    const merged = withChanges(found)
    monitorSwitchedOff.value = changedUnread.has('monitorEnabled') ? !here.monitorEnabled : monitorOff
    unreadBefore = null
    changedUnread.clear()
    settingsState.value = merged
    settingsUnread.value = false
    noteStored(storage, found)
  }
  hasInitialized = true
  attachLifecycleListeners()
}

watch(settingsState, () => scheduleSave(), { deep: true })
watch(settingsState, now => {
  if (!unreadBefore) return
  const before = new Map(valuesIn(unreadBefore))
  for (const [path, value] of valuesIn(now)) if (value !== before.get(path)) changedUnread.add(path)
  unreadBefore = copyOf(now)
}, { deep: true, flush: 'sync' })

// Edit one day's okay-to-get-up time or bedtime. Out-of-range values are ignored so the
// routine engine's "every night crosses midnight once" invariant always holds.
const updateDaySchedule = (day: number, patch: Partial<DaySchedule>): void => {
  const entry = settingsState.value.schedule[day]
  if (!entry) {
    return
  }
  if (patch.okayTime !== undefined && isValidOkayTime(patch.okayTime)) {
    entry.okayTime = normalizeWakeTime(patch.okayTime)
  }
  if (patch.bedtime !== undefined && isValidBedtime(patch.bedtime)) {
    entry.bedtime = normalizeWakeTime(patch.bedtime)
  }
}

// Replace the whole week (used by the presets). All-or-nothing.
const updateSchedule = (schedule: readonly DaySchedule[]): void => {
  if (schedule.length !== 7 || !schedule.every(isValidDaySchedule)) {
    return
  }
  settingsState.value.schedule = schedule.map(day => ({
    okayTime: normalizeWakeTime(day.okayTime),
    bedtime: normalizeWakeTime(day.bedtime)
  }))
  keepChosen({ schedule: settingsState.value.schedule })
}

const updateWindDownMinutes = (minutes: number): void => {
  if (isValidWindDown(minutes)) {
    settingsState.value.windDownMinutes = minutes
  }
}

const updateAwakeHoldMinutes = (minutes: number): void => {
  if (isValidAwakeHold(minutes)) {
    settingsState.value.awakeHoldMinutes = minutes
  }
}

const updateLastNapMinutes = (minutes: number): void => {
  if (isValidNapMinutes(minutes)) {
    settingsState.value.lastNapMinutes = minutes
  }
}

type ToggleKey = 'autoSchedule' | 'ambientAutoStart' | 'childLock' | 'sceneEnabled' | 'monitorEnabled'

const updateToggle = (key: ToggleKey, enabled: boolean): void => {
  settingsState.value[key] = Boolean(enabled)
}

/** Saved at once and in any case: another tab may have saved the other one, which this page doesn't hear of. */
const switchMonitor = (on: boolean): void => {
  settingsState.value.monitorEnabled = on
  keepChosen({ monitorEnabled: on })
  if (!saveSettings()) keepChosen({ monitorEnabled: on })
}

// Off keeps the saved style, so turning the picture back on brings back the
// one the parent had.

const updatePicture = (choice: PictureChoice): void => {
  if (choice === 'off') {
    settingsState.value.sceneEnabled = false
  } else if (isValidSceneStyle(choice)) {
    settingsState.value.sceneStyle = choice
    settingsState.value.sceneEnabled = true
    keepChosen({ sceneStyle: choice, sceneEnabled: true })
  }
}

const updateWakeDuration = (duration: number): void => {
  if (isValidDuration(duration)) {
    settingsState.value.wakeDuration = duration
  }
}

const updateBrightness = (mode: keyof Settings['brightness'], value: number): void => {
  if (isValidBrightness(value)) {
    settingsState.value.brightness[mode] = value
  }
}

const updateColor = (mode: keyof Settings['colors'], color: string): void => {
  if (isValidColor(color)) {
    settingsState.value.colors[mode] = color
  }
}

const updateChimeEnabled = (enabled: boolean): void => {
  settingsState.value.chimeEnabled = Boolean(enabled)
}

const updateAmbientSound = (sound: AmbientSoundId | null): void => {
  if (isValidAmbientSound(sound)) {
    settingsState.value.ambientSound = sound
  }
}

const updateAmbientVolume = (value: number): void => {
  if (isValidBrightness(value)) {
    settingsState.value.ambientVolume = value
  }
}

const updateSleepTimerMinutes = (minutes: number): void => {
  if (isValidSleepTimer(minutes)) {
    settingsState.value.sleepTimerMinutes = minutes
  }
}

const toggleSettings = (): void => {
  isSettingsOpen.value = !isSettingsOpen.value
}

// Reset and import are the parent replacing the settings on purpose, so they
// may also replace settings a newer version stored.
const replaceSettings = (settings: Settings): void => {
  newerSettingsStored.value = false
  // All of it, whatever is stored by now.
  lastStored = null
  settingsState.value = settings
  keepChosen(settings)
}

const resetSettings = (): void => replaceSettings(createDefaultSettings())

const exportSettings = (): string => {
  return serializeSettings(settingsState.value, 2)
}

const importSettings = (settingsJson: string): boolean => {
  const parsed = parseSettingsJson(settingsJson)
  if (!parsed) {
    console.warn('RiseLight: failed to import settings; input was not valid.')
    return false
  }

  replaceSettings(parsed)
  return true
}

const settingsApi = {
  settings: sharedSettings,
  isSettingsOpen,
  saveFailed: readonly(saveFailed),
  newerSettingsStored: readonly(newerSettingsStored),
  settingsUnread: readonly(settingsUnread),
  monitorSwitchedOff: readonly(monitorSwitchedOff),
  loadSettings,
  saveSettings,
  flushPendingSave,
  updateDaySchedule,
  updateSchedule,
  updateWakeDuration,
  updateWindDownMinutes,
  updateAwakeHoldMinutes,
  updateLastNapMinutes,
  updateToggle,
  switchMonitor,
  updatePicture,
  updateBrightness,
  updateColor,
  updateChimeEnabled,
  updateAmbientSound,
  updateAmbientVolume,
  updateSleepTimerMinutes,
  toggleSettings,
  resetSettings,
  exportSettings,
  importSettings,
  isValidOkayTime,
  isValidBedtime,
  isValidDuration,
  isValidBrightness,
  isValidColor,
  isValidAmbientSound,
  isValidSleepTimer
}

export const useSettings = () => {
  if (!hasInitialized && typeof window !== 'undefined') {
    loadSettings()
  }

  return settingsApi
}
