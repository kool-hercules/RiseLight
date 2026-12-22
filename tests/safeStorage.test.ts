import { describe, expect, it } from 'vitest'
import { safeGetItem, safeRemoveItem, safeSetItem } from '../utils/safeStorage'
import { MemoryStorage } from './helpers/memoryStorage'

describe('safeStorage', () => {
  it('reads, writes and removes through working storage', () => {
    const storage = new MemoryStorage()
    expect(safeSetItem(storage, 'k', 'v')).toBe(true)
    expect(safeGetItem(storage, 'k')).toBe('v')
    expect(safeRemoveItem(storage, 'k')).toBe(true)
    expect(safeGetItem(storage, 'k')).toBeNull()
  })

  it('treats missing storage as empty and unwritable', () => {
    expect(safeGetItem(null, 'k')).toBeNull()
    expect(safeSetItem(null, 'k', 'v')).toBe(false)
    expect(safeRemoveItem(null, 'k')).toBe(false)
  })

  it('never throws when storage is blocked or full', () => {
    const blocked = new MemoryStorage({ k: 'v' }, true, true)
    expect(safeGetItem(blocked, 'k')).toBeNull()
    expect(safeSetItem(blocked, 'k', 'v')).toBe(false)
    expect(safeRemoveItem(blocked, 'k')).toBe(false)
  })
})
