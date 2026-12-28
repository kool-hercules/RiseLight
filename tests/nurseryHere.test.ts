// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { holdNursery, isNurseryHere } from '../utils/nurseryHere'

afterEach(() => vi.unstubAllGlobals())

describe('whether this device is a nursery', () => {
  it('goes by what is stored where the browser has no locks', async () => {
    vi.stubGlobal('navigator', { userAgent: '' })
    expect(() => holdNursery()()).not.toThrow()
    expect(await isNurseryHere(async () => true)).toBe(true)
    expect(await isNurseryHere(async () => false)).toBe(false)
  })
  it('says it doesn\'t know, rather than no, when storage can\'t be read', async () => {
    vi.stubGlobal('navigator', { userAgent: '' })
    expect(await isNurseryHere(async () => { throw new Error('locked') })).toBeNull()
  })
})
