// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { nextTick } from 'vue'
import {
  LOCK_DEFAULT_MIGRATION_KEY,
  SETTINGS_SCHEMA_VERSION,
  SETTINGS_STORAGE_KEY,
  createDefaultSettings
} from '../utils/settings'

// useSettings is a module singleton that loads from localStorage on first use,
// so each test imports a fresh copy against the storage it has prepared.
const freshStore = async () => {
  vi.resetModules()
  const { useSettings } = await import('../composables/useSettings')
  return useSettings()
}

const stored = () => {
  const raw = window.localStorage.getItem(SETTINGS_STORAGE_KEY)
  return raw === null ? null : JSON.parse(raw)
}

const settle = async () => {
  await nextTick()
  vi.advanceTimersByTime(200)
}

beforeEach(() => {
  vi.useFakeTimers()
  window.localStorage.clear()
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('settings store persistence', () => {
  it('keeps a 0% brightness across a reload', async () => {
    const first = await freshStore()
    first.updateBrightness('night', 0)
    await settle()
    expect(stored().settings.brightness.night).toBe(0)

    const reloaded = await freshStore()
    expect(reloaded.settings.value.brightness.night).toBe(0)
  })

  it('keeps existing v3 user settings exactly on load', async () => {
    const custom = createDefaultSettings()
    custom.colors.night = '#123456'
    custom.brightness.awake = 0
    custom.schedule = custom.schedule.map((day, index) => index === 2 ? { okayTime: '06:15', bedtime: '20:05' } : day)
    window.localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify({ version: SETTINGS_SCHEMA_VERSION, settings: custom }))
    window.localStorage.setItem(LOCK_DEFAULT_MIGRATION_KEY, '1')

    const store = await freshStore()
    expect(store.settings.value).toEqual(custom)
    await settle()
    expect(stored().settings).toEqual(custom)
  })

  it('never saves edits over settings written by a newer version', async () => {
    const newer = JSON.stringify({ version: SETTINGS_SCHEMA_VERSION + 1, settings: { futureField: true } })
    window.localStorage.setItem(SETTINGS_STORAGE_KEY, newer)

    const store = await freshStore()
    expect(store.settings.value).toEqual(createDefaultSettings())
    // Its own warning, not the storage-unavailable one.
    expect(store.newerSettingsStored.value).toBe(true)
    expect(store.saveFailed.value).toBe(false)

    store.updateBrightness('night', 5)
    await settle()
    store.flushPendingSave()
    expect(store.saveSettings()).toBe(false)
    expect(window.localStorage.getItem(SETTINGS_STORAGE_KEY)).toBe(newer)
    // The lock reset is skipped too: it would also have saved over it.
    expect(window.localStorage.getItem(LOCK_DEFAULT_MIGRATION_KEY)).toBeNull()
  })

  it('lets an explicit reset or import replace settings from a newer version', async () => {
    const newer = JSON.stringify({ version: SETTINGS_SCHEMA_VERSION + 1, settings: { futureField: true } })
    window.localStorage.setItem(SETTINGS_STORAGE_KEY, newer)
    const store = await freshStore()
    store.resetSettings()
    await settle()
    expect(store.newerSettingsStored.value).toBe(false)
    expect(stored().version).toBe(SETTINGS_SCHEMA_VERSION)

    window.localStorage.setItem(SETTINGS_STORAGE_KEY, newer)
    const again = await freshStore()
    const imported = createDefaultSettings()
    imported.colors.night = '#123456'
    expect(again.importSettings(JSON.stringify({ version: SETTINGS_SCHEMA_VERSION, settings: imported }))).toBe(true)
    await settle()
    expect(stored().settings.colors.night).toBe('#123456')
  })

  it('debounces a burst of edits into one write', async () => {
    const store = await freshStore()
    await settle()
    const setItem = vi.spyOn(window.localStorage, 'setItem')
    for (let value = 10; value <= 50; value += 10) {
      store.updateBrightness('night', value)
      await nextTick()
    }
    vi.advanceTimersByTime(200)
    const settingsWrites = setItem.mock.calls.filter(([key]) => key === SETTINGS_STORAGE_KEY)
    expect(settingsWrites).toHaveLength(1)
    expect(stored().settings.brightness.night).toBe(50)
  })

  it('flushes a pending save when the page is hidden or torn down', async () => {
    const store = await freshStore()
    await settle()

    store.updateColor('wake', '#abcdef')
    await nextTick()
    window.dispatchEvent(new Event('pagehide'))
    expect(stored().settings.colors.wake).toBe('#abcdef')

    store.updateColor('wake', '#fedcba')
    await nextTick()
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' })
    document.dispatchEvent(new Event('visibilitychange'))
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' })
    expect(stored().settings.colors.wake).toBe('#fedcba')
  })

  it('does nothing on pagehide when no save is pending', async () => {
    await freshStore()
    await settle()
    const setItem = vi.spyOn(window.localStorage, 'setItem')
    window.dispatchEvent(new Event('pagehide'))
    expect(setItem).not.toHaveBeenCalled()
  })
})
