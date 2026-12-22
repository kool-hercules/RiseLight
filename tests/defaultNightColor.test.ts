import { describe, expect, it } from 'vitest'
import {
  LOCK_DEFAULT_MIGRATION_KEY,
  SETTINGS_STORAGE_KEY,
  createDefaultSettings,
  loadSettingsFromStorage
} from '../utils/settings'

// Taken from the loader's signature rather than imported, so this file does not
// depend on which module declares the storage type.
type StorageLike = NonNullable<Parameters<typeof loadSettingsFromStorage>[0]>

// A self-contained storage so this file does not depend on shared helpers.
const storageWith = (values: Record<string, string>): StorageLike => {
  const map = new Map(Object.entries(values))
  return {
    getItem: key => map.get(key) ?? null,
    setItem: (key, value) => { map.set(key, value) },
    removeItem: key => { map.delete(key) }
  }
}

const stored = (colors: Record<string, string>) => storageWith({
  [LOCK_DEFAULT_MIGRATION_KEY]: '1',
  [SETTINGS_STORAGE_KEY]: JSON.stringify({ version: 3, settings: { colors } })
})

describe('default morning colours', () => {
  it('runs blue through almost time and a soft coral pink for okay to get up', () => {
    const { wake, awake } = createDefaultSettings().colors
    expect(wake).toBe('#3b82f6')
    expect(awake).toBe('#ff8a80')
  })

  it('never replaces saved morning colours, including the old orange and green defaults', () => {
    const loaded = loadSettingsFromStorage(stored({ wake: '#ff9500', awake: '#34c759' }))
    expect(loaded.colors.wake).toBe('#ff9500')
    expect(loaded.colors.awake).toBe('#34c759')
  })

  it('fills in only the morning colours that were never saved', () => {
    const loaded = loadSettingsFromStorage(stored({ night: '#ff3b30', wake: '#ff9500' }))
    expect(loaded.colors.wake).toBe('#ff9500')
    expect(loaded.colors.awake).toBe('#ff8a80')
  })
})

describe('default "stay in bed" colour', () => {
  it('is a soft warm white: every channel high, with red above green above blue', () => {
    const night = createDefaultSettings().colors.night
    const [r, g, b] = [1, 3, 5].map(index => parseInt(night.slice(index, index + 2), 16))
    expect(Math.min(r, g, b)).toBeGreaterThan(0xb0)
    expect(r).toBeGreaterThan(g)
    expect(g).toBeGreaterThan(b)
  })

  it('is what a new install gets', () => {
    expect(loadSettingsFromStorage(storageWith({})).colors.night).toBe(createDefaultSettings().colors.night)
  })

  it('never replaces a colour already saved, including the old red default', () => {
    expect(loadSettingsFromStorage(stored({ night: '#ff3b30' })).colors.night).toBe('#ff3b30')
    expect(loadSettingsFromStorage(stored({ night: '#123456' })).colors.night).toBe('#123456')
  })

  it('fills in only when no night colour was ever saved', () => {
    expect(loadSettingsFromStorage(stored({ awake: '#00ff00' })).colors.night).toBe(createDefaultSettings().colors.night)
  })
})
