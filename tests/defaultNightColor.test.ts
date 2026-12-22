import { describe, expect, it } from 'vitest'
import {
  LOCK_DEFAULT_MIGRATION_KEY,
  SETTINGS_STORAGE_KEY,
  createDefaultSettings,
  loadSettingsFromStorage,
  type StorageLike
} from '../utils/settings'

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
