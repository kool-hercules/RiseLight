import { generateKeyPairSync } from 'node:crypto'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { noticesFor, saidNotices } from '../netlify/functions/_lib/notices'

const ipad = { id: 'ipad', kind: 'nursery', household_id: 'family', monitor_id: 'room' }
const sound = vi.fn(async () => 'sound' as const)
const key = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()

beforeEach(() => {
  vi.stubEnv('APPLE_PUSH_KEY', key)
  vi.stubEnv('APPLE_PUSH_KEY_ID', 'TESTKEY')
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
})
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); vi.useRealTimers(); sound.mockClear() })

it('gives an iPad what its phones chose', async () => {
  vi.stubEnv('NOTICE_HOUSEHOLDS', 'other, FAMILY')
  expect(await noticesFor(ipad, true, sound)).toBe('sound')
  expect(await noticesFor(ipad, true, async () => 'off')).toBeNull()
})

it.each<[string, string | undefined, typeof ipad, boolean]>([
  ['a family that isn’t listed', 'other', ipad, true],
  ['anybody while the setting is missing', undefined, ipad, true],
  ['a page that can’t report trouble', 'family', ipad, false],
  ['a phone', 'family', { ...ipad, kind: 'member' }, true]
])('gives %s nothing, and doesn’t even look', async (_who, households, device, reportsTrouble) => {
  vi.stubEnv('NOTICE_HOUSEHOLDS', households)
  expect(await noticesFor(device, reportsTrouble, sound)).toBeNull()
  expect(sound).not.toHaveBeenCalled()
})

it('never has an iPad listen while nothing could be sent', async () => {
  vi.stubEnv('NOTICE_HOUSEHOLDS', 'family')
  vi.stubEnv('APPLE_PUSH_KEY', '')
  expect(await noticesFor(ipad, true, sound)).toBeNull()
  expect(sound).not.toHaveBeenCalled()
})

it('doesn’t take a failed look-up for Off, nor waits for a slow one', async () => {
  vi.stubEnv('NOTICE_HOUSEHOLDS', 'family')
  expect(await noticesFor(ipad, true, async () => { throw new Error('no database') })).toBe('unknown')
  vi.useFakeTimers()
  const slow = noticesFor(ipad, true, () => new Promise(() => undefined))
  await vi.advanceTimersByTimeAsync(2_000)
  expect(await slow).toBe('unknown')
  expect(saidNotices('unknown')).toEqual({ noticesUnknown: true })
  expect(saidNotices(null)).toEqual({})
})
