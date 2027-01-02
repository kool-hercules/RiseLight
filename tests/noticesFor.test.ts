import { generateKeyPairSync } from 'node:crypto'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { noticesFor, noticesOn } from '../netlify/functions/_lib/notices'

const ipad = { id: 'ipad', kind: 'nursery', household_id: 'family', monitor_id: 'room' }
const sound = vi.fn(async () => ({ choice: 'sound' as const, endsInMs: null, allEndInMs: null }))
const key = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()

beforeEach(() => {
  vi.stubEnv('APPLE_PUSH_KEY', key)
  vi.stubEnv('APPLE_PUSH_KEY_ID', 'TESTKEY')
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
})
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); vi.useRealTimers(); sound.mockClear() })

it('gives an iPad what its phones chose', async () => {
  vi.stubEnv('NOTICE_HOUSEHOLDS', 'other, FAMILY')
  expect(await noticesFor(ipad, true, sound)).toEqual({ notices: 'sound', noticesAskInMs: 86_400_000 })
  expect(await noticesFor(ipad, true, async () => ({ choice: 'off', endsInMs: null, allEndInMs: null }))).toEqual({ noticesAskInMs: 86_400_000 })
})

it.each<[string, string | undefined, typeof ipad, boolean]>([
  ['a family that isn’t listed', 'other', ipad, true],
  ['anybody while the setting is missing', undefined, ipad, true],
  ['a page that can’t report trouble', 'family', ipad, false],
  ['a phone', 'family', { ...ipad, kind: 'member' }, true]
])('gives %s nothing, and doesn’t even look', async (_who, households, device, followsChoices) => {
  vi.stubEnv('NOTICE_HOUSEHOLDS', households)
  expect(await noticesFor(device, followsChoices, sound)).toEqual({})
  expect(sound).not.toHaveBeenCalled()
})

it('never has an iPad listen while nothing could be sent', async () => {
  vi.stubEnv('NOTICE_HOUSEHOLDS', 'family')
  vi.stubEnv('APPLE_PUSH_KEY', '')
  expect(await noticesFor(ipad, true, sound)).toEqual({})
  expect(sound).not.toHaveBeenCalled()
})

it('offers no alerts to a family without LiveKit, whose iPads don’t listen for them', async () => {
  const [free, approved] = ['aaaaaaaa-1111-4111-8111-111111111111', 'bbbbbbbb-2222-4222-8222-222222222222']
  vi.stubEnv('NOTICE_HOUSEHOLDS', `${free}, ${approved}`)
  expect([free, approved].map(noticesOn)).toEqual([true, true])
  vi.stubEnv('LIVEKIT_HOUSEHOLDS', approved)
  expect([free, approved].map(noticesOn)).toEqual([false, true])
  expect(await noticesFor({ ...ipad, household_id: free }, true, sound)).toEqual({})
  expect(sound).not.toHaveBeenCalled()
})

it('doesn’t take a failed look-up for Off, nor waits for a slow one', async () => {
  vi.stubEnv('NOTICE_HOUSEHOLDS', 'family')
  expect(await noticesFor(ipad, true, async () => { throw new Error('no database') })).toEqual({ noticesUnknown: true })
  vi.useFakeTimers()
  const slow = noticesFor(ipad, true, () => new Promise(() => undefined))
  await vi.advanceTimersByTimeAsync(2_000)
  expect(await slow).toEqual({ noticesUnknown: true })
})

it('says how long it holds, and never longer than a day, as a timer can’t wait for weeks', async () => {
  vi.stubEnv('NOTICE_HOUSEHOLDS', 'family')
  const ask = (endsInMs: number) => noticesFor(ipad, true, async () => ({ choice: 'sound', endsInMs, allEndInMs: endsInMs === 7_000 ? 9_000 : null }))
  expect(await ask(7_000)).toEqual({ notices: 'sound', noticesAskInMs: 7_000, noticesEndInMs: 9_000 })
  expect(await ask(61_000)).toEqual({ notices: 'sound', noticesAskInMs: 61_000 })
  expect(await ask(40 * 86_400_000)).toEqual({ notices: 'sound', noticesAskInMs: 86_400_000 })
})
