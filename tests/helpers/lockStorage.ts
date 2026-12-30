import { vi } from 'vitest'

/** All of localStorage: nothing can be read until `open`. Writes would land, and are counted. */
export const lockStorage = () => {
  const own = window.localStorage
  const setItem = vi.fn((key: string, value: string) => own.setItem(key, value))
  const locked = { getItem: () => { throw new Error('locked') }, setItem, removeItem: (key: string) => own.removeItem(key) }
  const spy = vi.spyOn(window, 'localStorage', 'get').mockReturnValue(locked as never)
  return { setItem, open: () => spy.mockRestore() }
}
