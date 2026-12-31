// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { nextTick } from 'vue'
import { lockStorage } from './helpers/lockStorage'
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

describe('storage that stops taking changes', () => {
  it.each([
    ['is gone', () => vi.spyOn(window, 'localStorage', 'get').mockReturnValue(null as never)],
    ['refuses to write', () => vi.spyOn(window, 'localStorage', 'get').mockReturnValue({
      getItem: () => null, setItem: () => { throw new Error('full') }, removeItem: () => undefined
    } as never)]
  ])('warns, and saves once it can again, when it %s', async (_what, block) => {
    const store = await freshStore()
    store.updateToggle('monitorEnabled', false)
    await settle()
    const blocked = block()
    store.updateToggle('monitorEnabled', true)
    await settle()
    expect(store.saveFailed.value).toBe(true)
    await vi.advanceTimersByTimeAsync(20_000)
    expect(store.saveFailed.value).toBe(true)
    blocked.mockRestore()
    await vi.advanceTimersByTimeAsync(6_000)
    expect(store.saveFailed.value).toBe(false)
    expect(stored().settings.monitorEnabled).toBe(true)
    expect((await freshStore()).settings.value.monitorEnabled).toBe(true)
  })
})

describe('another tab that saves while this one can’t', () => {
  const failing = async () => {
    const store = await freshStore()
    store.updateBrightness('night', 10)
    await settle()
    const real = window.localStorage
    const full = vi.spyOn(window, 'localStorage', 'get').mockReturnValue({
      getItem: (key: string) => real.getItem(key), setItem: () => { throw new Error('full') }, removeItem: () => undefined
    } as never)
    store.updateToggle('monitorEnabled', true)
    await settle()
    expect(store.saveFailed.value).toBe(true)
    return { store, full, real }
  }

  it('keeps what that tab saved, with what was changed here on top', async () => {
    const { store, full, real } = await failing()
    const theirs = stored()
    theirs.settings.brightness.night = 55
    theirs.settings.schedule[3].okayTime = '06:15'
    // It saves twice, and this one still can't in between.
    real.setItem(SETTINGS_STORAGE_KEY, JSON.stringify({ ...theirs, settings: { ...theirs.settings, brightness: { ...theirs.settings.brightness, night: 33 } } }))
    await vi.advanceTimersByTimeAsync(6_000)
    expect(store.settings.value.brightness.night).toBe(33)
    real.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(theirs))
    full.mockRestore()
    await vi.advanceTimersByTimeAsync(6_000)
    expect(store.saveFailed.value).toBe(false)
    expect(stored().settings).toMatchObject({ monitorEnabled: true, brightness: { night: 55 } })
    expect(stored().settings.schedule[3].okayTime).toBe('06:15')
    expect(store.settings.value.brightness.night).toBe(55)
  })

  it('loses to the last choice made here, also one that is back to what it was', async () => {
    const { store, full, real } = await failing()
    full.mockRestore()
    await vi.advanceTimersByTimeAsync(6_000)
    const theirs = stored()
    const again = vi.spyOn(window, 'localStorage', 'get').mockReturnValue({
      getItem: (key: string) => real.getItem(key), setItem: () => { throw new Error('full') }, removeItem: () => undefined
    } as never)
    store.updateToggle('monitorEnabled', false)
    await settle()
    store.updateToggle('monitorEnabled', true)
    await settle()
    theirs.settings.monitorEnabled = false
    theirs.settings.brightness.night = 55
    real.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(theirs))
    // Still failing with theirs taken in, and then not.
    await vi.advanceTimersByTimeAsync(6_000)
    again.mockRestore()
    await vi.advanceTimersByTimeAsync(6_000)
    expect(stored().settings).toMatchObject({ monitorEnabled: true, brightness: { night: 55 } })
  })

  it('never writes over a newer version’s, unless somebody resets on purpose', async () => {
    const { store, full, real } = await failing()
    const newer = JSON.stringify({ version: SETTINGS_SCHEMA_VERSION + 1, settings: { other: true } })
    real.setItem(SETTINGS_STORAGE_KEY, newer)
    full.mockRestore()
    await vi.advanceTimersByTimeAsync(20_000)
    expect(real.getItem(SETTINGS_STORAGE_KEY)).toBe(newer)
    expect(store.newerSettingsStored.value).toBe(true)
    store.resetSettings()
    await settle()
    expect(stored().version).toBe(SETTINGS_SCHEMA_VERSION)
  })
})

describe('another tab that saves too', () => {
  /** What it saves, on top of what is stored. This page hears of it, or not (yet). */
  const theirs = (change: (settings: ReturnType<typeof createDefaultSettings>) => void, heard = false) => {
    const all = stored()
    change(all.settings)
    window.localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(all))
    if (heard) window.dispatchEvent(new StorageEvent('storage', { key: SETTINGS_STORAGE_KEY }))
  }
  const opened = async (monitorEnabled: boolean) => {
    const settings = { ...createDefaultSettings(), monitorEnabled }
    window.localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify({ version: SETTINGS_SCHEMA_VERSION, settings }))
    const store = await freshStore()
    await settle()
    return store
  }

  it.each([false, true])('keeps what it saved: a change here writes only itself (heard of it: %s)', async heard => {
    const store = await opened(false)
    theirs(settings => { settings.monitorEnabled = true; settings.brightness.wake = 41; settings.schedule[3].okayTime = '06:15' }, heard)
    store.updateBrightness('night', 7)
    await settle()
    expect(stored().settings).toMatchObject({ monitorEnabled: true, brightness: { night: 7, wake: 41 } })
    expect(stored().settings.schedule[3].okayTime).toBe('06:15')
    // And the next one too, now that this page has saved itself.
    store.updateColor('wake', '#abcdef')
    await settle()
    expect(stored().settings).toMatchObject({ monitorEnabled: true, colors: { wake: '#abcdef' }, brightness: { night: 7, wake: 41 } })
  })

  it('is heard of at once, and what it saved is not saved again', async () => {
    const store = await opened(false)
    theirs(settings => { settings.brightness.wake = 41 }, true)
    expect(store.settings.value.brightness.wake).toBe(41)
    const setItem = vi.spyOn(window.localStorage, 'setItem')
    await settle()
    expect(setItem).not.toHaveBeenCalled()
  })

  it('loses to a change made here that is not saved yet', async () => {
    const store = await opened(false)
    store.updateBrightness('night', 7)
    theirs(settings => { settings.brightness.night = 55; settings.brightness.wake = 41 }, true)
    expect(store.settings.value.brightness).toMatchObject({ night: 7, wake: 41 })
    await settle()
    expect(stored().settings.brightness).toMatchObject({ night: 7, wake: 41 })
  })

  it('never switches this page’s monitor, and has its own choice kept in storage', async () => {
    const running = await opened(true)
    theirs(settings => { settings.monitorEnabled = false }, true)
    expect(running.settings.value.monitorEnabled).toBe(true)
    running.updateBrightness('night', 7)
    await settle()
    expect(running.settings.value.monitorEnabled).toBe(true)
    expect(stored().settings.monitorEnabled).toBe(false)
    running.switchMonitor(true)
    expect(stored().settings.monitorEnabled).toBe(true)

    const old = await opened(false)
    theirs(settings => { settings.monitorEnabled = true }, true)
    expect(old.settings.value.monitorEnabled).toBe(false)
    // Off, chosen here on purpose, counts.
    old.switchMonitor(false)
    expect(stored().settings.monitorEnabled).toBe(false)
  })

  it.each([['nothing', null], ['nonsense', '{']])('leaves a monitor on when storage holds %s', async (_what, raw) => {
    const put = () => {
      if (raw === null) window.localStorage.removeItem(SETTINGS_STORAGE_KEY)
      else window.localStorage.setItem(SETTINGS_STORAGE_KEY, raw)
      window.dispatchEvent(new StorageEvent('storage', { key: raw === null ? null : SETTINGS_STORAGE_KEY }))
    }
    const running = await opened(true)
    put()
    expect(running.settings.value.monitorEnabled).toBe(true)
    running.updateBrightness('night', 7)
    await settle()
    expect(stored().settings).toMatchObject({ monitorEnabled: true, brightness: { night: 7 } })

    // Switched on in another tab, as this page knows.
    const old = await opened(false)
    theirs(settings => { settings.monitorEnabled = true }, true)
    put()
    old.updateBrightness('night', 8)
    await settle()
    expect(stored().settings).toMatchObject({ monitorEnabled: true, brightness: { night: 8 } })
  })

  it('is not written over while storage can’t be read', async () => {
    const store = await opened(false)
    theirs(settings => { settings.monitorEnabled = true })
    const real = window.localStorage
    const setItem = vi.fn()
    const blocked = vi.spyOn(window, 'localStorage', 'get').mockReturnValue({
      getItem: () => { throw new Error('locked') }, setItem, removeItem: () => undefined
    } as never)
    window.dispatchEvent(new StorageEvent('storage', { key: SETTINGS_STORAGE_KEY }))
    store.updateBrightness('night', 7)
    await settle()
    expect(setItem).not.toHaveBeenCalled()
    expect(store.saveFailed.value).toBe(true)
    blocked.mockRestore()
    await vi.advanceTimersByTimeAsync(6_000)
    expect(store.saveFailed.value).toBe(false)
    expect(JSON.parse(real.getItem(SETTINGS_STORAGE_KEY)!).settings).toMatchObject({ monitorEnabled: true, brightness: { night: 7 } })
  })

  it.each([false, true])('is left alone if it is a newer version, and the monitor stays on (heard of it: %s)', async heard => {
    const store = await opened(true)
    const newer = JSON.stringify({ version: SETTINGS_SCHEMA_VERSION + 1, settings: { monitorEnabled: false } })
    window.localStorage.setItem(SETTINGS_STORAGE_KEY, newer)
    if (heard) window.dispatchEvent(new StorageEvent('storage', { key: SETTINGS_STORAGE_KEY }))
    store.updateBrightness('night', 7)
    await settle()
    expect(window.localStorage.getItem(SETTINGS_STORAGE_KEY)).toBe(newer)
    expect(store.newerSettingsStored.value).toBe(true)
    expect(store.settings.value.monitorEnabled).toBe(true)
  })

  it('is replaced by a reset', async () => {
    const store = await opened(false)
    theirs(settings => { settings.brightness.wake = 41 })
    store.resetSettings()
    await settle()
    expect(stored().settings).toEqual(createDefaultSettings())
  })
})

describe('storage that gives no answer at first', () => {
  const custom = () => ({ ...createDefaultSettings(), childLock: true, monitorEnabled: true, schedule: createDefaultSettings().schedule.map(() => ({ okayTime: '06:15', bedtime: '20:05' })) })
  let locked: ReturnType<typeof lockStorage>
  const lock = () => { locked = lockStorage() }
  const put = (settings: unknown) => {
    window.localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify({ version: SETTINGS_SCHEMA_VERSION, settings }))
    window.localStorage.setItem(LOCK_DEFAULT_MIGRATION_KEY, '1')
  }

  it('saves the monitor as on at once, also where this page has it on and another tab saved it as off', async () => {
    put({ ...custom(), monitorEnabled: true })
    const store = await freshStore()
    put({ ...custom(), monitorEnabled: false })
    store.switchMonitor(true)
    expect(stored().settings.monitorEnabled).toBe(true)
  })

  it('never saves defaults over what is stored, and takes it up once it can be read', async () => {
    put(custom())
    lock()
    const store = await freshStore()
    expect(store.settingsUnread.value).toBe(true)
    expect(store.settings.value.monitorEnabled).toBe(false)
    store.flushPendingSave()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(locked.setItem).not.toHaveBeenCalled()
    locked.open()
    await vi.advanceTimersByTimeAsync(2_000)
    expect(store.settingsUnread.value).toBe(false)
    expect(store.settings.value).toEqual(custom())
    expect(stored().settings).toEqual(custom())
    expect(store.monitorSwitchedOff.value).toBe(false)
  })

  it('knows afterwards that the monitor had been switched off', async () => {
    put({ ...custom(), monitorEnabled: false })
    lock()
    const store = await freshStore()
    expect(store.monitorSwitchedOff.value).toBe(false)
    locked.open()
    await vi.advanceTimersByTimeAsync(2_000)
    expect(store.monitorSwitchedOff.value).toBe(true)
    expect(store.settings.value.monitorEnabled).toBe(false)
  })

  it('keeps what somebody changed meanwhile, also back to where it was, and nothing else', async () => {
    put(custom())
    lock()
    const store = await freshStore()
    store.updateBrightness('night', 3)
    store.updateToggle('monitorEnabled', true)
    store.updateToggle('monitorEnabled', false)
    await settle()
    expect(store.saveFailed.value).toBe(true)
    locked.open()
    await vi.advanceTimersByTimeAsync(2_000)
    expect(store.settings.value).toEqual({ ...custom(), monitorEnabled: false, brightness: { ...custom().brightness, night: 3 } })
    expect(store.monitorSwitchedOff.value).toBe(true)
    expect(stored().settings.monitorEnabled).toBe(false)
    expect(store.saveFailed.value).toBe(false)
  })

  // Nothing in it is what the defaults say.
  const unlikeDefaults = () => ({
    ...custom(), sceneEnabled: false,
    brightness: { bedtime: 11, night: 12, wake: 13, awake: 14 },
    colors: { bedtime: '#111111', night: '#222222', wake: '#333333', awake: '#444444' },
    schedule: custom().schedule.map((_day, i) => ({ okayTime: `05:1${i}`, bedtime: `21:1${i}` }))
  })
  const meanwhile = async (change: (store: Awaited<ReturnType<typeof freshStore>>) => void) => {
    put(unlikeDefaults())
    lock()
    const store = await freshStore()
    change(store)
    locked.open()
    await vi.advanceTimersByTimeAsync(2_000)
    expect(store.settings.value).toEqual(stored().settings)
    return stored().settings
  }

  it('keeps one changed value without its neighbours', async () => {
    const own = unlikeDefaults()
    expect(await meanwhile(store => {
      store.updateBrightness('night', 3)
      store.updateColor('wake', '#abcdef')
      store.updateDaySchedule(3, { okayTime: '08:20' })
    })).toEqual({
      ...own,
      brightness: { ...own.brightness, night: 3 },
      colors: { ...own.colors, wake: '#abcdef' },
      schedule: own.schedule.map((day, i) => i === 3 ? { ...day, okayTime: '08:20' } : day)
    })
  })

  it('takes a whole week or picture that was chosen, also where the defaults say the same', async () => {
    const { schedule, sceneStyle } = createDefaultSettings()
    expect(await meanwhile(store => { store.updateSchedule(schedule); store.updatePicture(sceneStyle) }))
      .toEqual({ ...unlikeDefaults(), schedule, sceneStyle, sceneEnabled: true })
  })

  it.each([false, true])('takes "switched off" and the settings from one read (monitor on: %s)', async on => {
    put({ ...custom(), monitorEnabled: on })
    const real = window.localStorage
    let reads = 0
    // Only the first read of the settings fails.
    vi.spyOn(window, 'localStorage', 'get').mockReturnValue({
      getItem: (key: string) => {
        if (key === SETTINGS_STORAGE_KEY && ++reads === 1) throw new Error('locked')
        return real.getItem(key)
      },
      setItem: (key: string, value: string) => real.setItem(key, value),
      removeItem: (key: string) => real.removeItem(key)
    } as never)
    const store = await freshStore()
    await vi.advanceTimersByTimeAsync(2_000)
    expect(store.settings.value.monitorEnabled).toBe(on)
    expect(store.monitorSwitchedOff.value).toBe(!on)
  })

  it('keeps a monitor that somebody turned on when a later look fails too', async () => {
    put({ ...custom(), monitorEnabled: false })
    const real = window.localStorage
    // Fails, answers whether it can be read, fails for the settings, and then works.
    const answers = [false, true, false]
    vi.spyOn(window, 'localStorage', 'get').mockReturnValue({
      getItem: (key: string) => {
        if (key === SETTINGS_STORAGE_KEY && answers.length && !answers.shift()) throw new Error('locked')
        return real.getItem(key)
      },
      setItem: (key: string, value: string) => real.setItem(key, value),
      removeItem: (key: string) => real.removeItem(key)
    } as never)
    const store = await freshStore()
    store.updateToggle('monitorEnabled', true)
    await vi.advanceTimersByTimeAsync(1_100)
    expect(answers).toEqual([])
    expect(store.settingsUnread.value).toBe(true)
    expect(store.settings.value.monitorEnabled).toBe(true)
    await vi.advanceTimersByTimeAsync(2_000)
    expect(store.settingsUnread.value).toBe(false)
    expect(store.settings.value).toEqual({ ...custom(), monitorEnabled: true })
    expect(store.monitorSwitchedOff.value).toBe(false)
    expect(stored().settings.monitorEnabled).toBe(true)
  })

  it('lets an explicit reset replace them', async () => {
    expect(await meanwhile(store => store.resetSettings())).toEqual(createDefaultSettings())
  })

  it('is a first run if nothing was stored after all', async () => {
    lock()
    const store = await freshStore()
    locked.open()
    await vi.advanceTimersByTimeAsync(2_000)
    expect(store.settingsUnread.value).toBe(false)
    expect(store.monitorSwitchedOff.value).toBe(false)
    expect(stored().settings).toEqual(createDefaultSettings())
  })
})
