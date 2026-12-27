// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { holdNursery, isNurseryHere } from '../utils/nurseryHere'
import { isIpad } from '../utils/isIpad'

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

it.each([
  ['Mozilla/5.0 (iPad; CPU OS 17_5 like Mac OS X)', 5, 744, true],
  ['Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', 5, 744, true],
  ['Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', 0, 900, false],
  ['Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', 5, 440, false],
  ['Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X)', 5, 440, false],
  ['Mozilla/5.0 (Linux; Android 14; Pixel Tablet)', 5, 800, false],
  ['Mozilla/5.0 (Windows NT 10.0; Win64; x64)', 10, 900, false]
])('%s with %i touches on a screen %i wide is an iPad: %s', (userAgent, maxTouchPoints, width, expected) => {
  vi.stubGlobal('navigator', { userAgent, maxTouchPoints })
  vi.stubGlobal('screen', { width: width * 1.5, height: width })
  expect(isIpad()).toBe(expected)
})
