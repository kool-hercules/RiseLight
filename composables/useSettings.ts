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
import { canRead, getBrowserStorage } from '../utils/safeStorage'
import { readMonitorOff } from '../utils/startPage'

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
const changedUnread = new Set<keyof Settings>()
let unreadBefore: Settings | null = null
/** Somebody switched the monitor off here, as opposed to nothing readable being stored about it. */
const monitorSwitchedOff = ref(false)
let hasInitialized = false
let saveTimer: ReturnType<typeof setTimeout> | null = null

const SAVE_DEBOUNCE_MS = 150
const READ_AGAIN_MS = 1_000

const saveSettings = (): boolean => {
  if (newerSettingsStored.value) {
    return false
  }

  const storage = getBrowserStorage()
  if (!storage) {
    return false
  }
  if (settingsUnread.value) {
    saveFailed.value = true
    return false
  }

  const ok = saveSettingsToStorage(storage, settingsState.value)
  saveFailed.value = !ok
  return ok
}

// Slider drags emit a burst of mutations; debounce so we serialize and hit
// localStorage once the value settles instead of on every intermediate step.
const scheduleSave = (): void => {
  if (saveTimer) {
    clearTimeout(saveTimer)
  }

  saveTimer = setTimeout(() => {
    saveTimer = null
    saveSettings()
  }, SAVE_DEBOUNCE_MS)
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
const keysOf = (settings: Settings) => Object.keys(settings) as (keyof Settings)[]

const readAgain = (): void => {
  setTimeout(() => {
    if (!settingsUnread.value) return
    if (canRead(getBrowserStorage(), SETTINGS_STORAGE_KEY)) loadSettings()
    else readAgain()
  }, READ_AGAIN_MS)
}

const loadSettings = (): void => {
  const storage = getBrowserStorage()
  // Before anything is saved over it.
  let switchedOff = readMonitorOff(storage)
  const { settings: found, status } = readStoredSettings(storage)
  if (status === 'unavailable') {
    settingsState.value = found
    unreadBefore = copyOf(found)
    settingsUnread.value = true
    readAgain()
  } else {
    newerSettingsStored.value = status === 'newer'
    if (newerSettingsStored.value) {
      console.warn('RiseLight: stored settings are from a newer version; using defaults without saving over them.')
    }
    const here = settingsState.value
    const kept = Object.fromEntries([...changedUnread].map(key => [key, here[key]])) as Partial<Settings>
    if (kept.monitorEnabled !== undefined) switchedOff = !kept.monitorEnabled
    unreadBefore = null
    changedUnread.clear()
    monitorSwitchedOff.value = switchedOff
    settingsState.value = { ...found, ...kept }
    settingsUnread.value = false
  }
  hasInitialized = true
  attachLifecycleListeners()
}

watch(settingsState, scheduleSave, { deep: true })
watch(settingsState, now => {
  if (!unreadBefore) return
  for (const key of keysOf(now)) if (JSON.stringify(now[key]) !== JSON.stringify(unreadBefore[key])) changedUnread.add(key)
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

// Off keeps the saved style, so turning the picture back on brings back the
// one the parent had.

const updatePicture = (choice: PictureChoice): void => {
  if (choice === 'off') {
    settingsState.value.sceneEnabled = false
  } else if (isValidSceneStyle(choice)) {
    settingsState.value.sceneStyle = choice
    settingsState.value.sceneEnabled = true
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
  settingsState.value = settings
  if (settingsUnread.value) for (const key of keysOf(settings)) changedUnread.add(key)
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
