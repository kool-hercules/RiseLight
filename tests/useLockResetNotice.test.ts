// @vitest-environment happy-dom
import { beforeEach, describe, expect, it } from 'vitest'
import { useLockResetNotice } from '../composables/useLockResetNotice'
import { LOCK_RESET_NOTICE_KEY } from '../utils/settings'

describe('useLockResetNotice', () => {
  beforeEach(() => localStorage.clear())

  it('is hidden unless the reset flagged it', () => {
    expect(useLockResetNotice().show.value).toBe(false)
  })

  it('shows after a reset and stays dismissed once acknowledged', () => {
    localStorage.setItem(LOCK_RESET_NOTICE_KEY, '1')
    const notice = useLockResetNotice()
    expect(notice.show.value).toBe(true)
    notice.dismiss()
    expect(notice.show.value).toBe(false)
    expect(localStorage.getItem(LOCK_RESET_NOTICE_KEY)).toBeNull()
    expect(useLockResetNotice().show.value).toBe(false)
  })

  it('does not throw when storage is blocked', () => {
    const original = Object.getOwnPropertyDescriptor(window, 'localStorage')!
    Object.defineProperty(window, 'localStorage', { get() { throw new Error('denied') }, configurable: true })
    try {
      const notice = useLockResetNotice()
      expect(notice.show.value).toBe(false)
      expect(() => notice.dismiss()).not.toThrow()
    } finally {
      Object.defineProperty(window, 'localStorage', original)
    }
  })
})
