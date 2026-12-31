import { afterEach, expect, it, vi } from 'vitest'
import { noticesFor } from '../netlify/functions/_lib/notices'

const ipad = { id: 'ipad', kind: 'nursery', household_id: 'family' }
const sound = vi.fn(async () => 'sound' as const)

afterEach(() => { vi.unstubAllEnvs(); sound.mockClear() })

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

it('has nothing to give yet, also for a family that is listed', async () => {
  vi.stubEnv('NOTICE_HOUSEHOLDS', 'family')
  expect(await noticesFor(ipad, true)).toBeNull()
})
