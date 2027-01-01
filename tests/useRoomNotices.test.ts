// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const own = vi.hoisted(() => ({ use: vi.fn(), relearn: vi.fn(), lookAfresh: vi.fn(), stop: vi.fn(), state: (_state: object): void => undefined }))
vi.mock('../utils/roomNotice/roomNotice', () => ({ createRoomNotice: ({ onState }: { onState: (state: object) => void }) => { own.state = onState; return own } }))

import { useRoomNotices } from '../composables/useRoomNotices'
import type { Copy } from '../utils/nurseryCapture'

// The rest, with the real owner of the camera and microphone: idlePublisher.test.ts.

beforeEach(() => { vi.useFakeTimers(); vi.clearAllMocks() })
afterEach(() => vi.useRealTimers())

it.each(['the last phone chose Off', 'it may no longer run'])('hands back a microphone that opens after %s, and doesn’t listen to it', async why => {
  let mayRun = true
  let opens!: (copy: Copy) => void
  const borrow = vi.fn(() => new Promise<Copy>(resolve => { opens = resolve }))
  const notices = useRoomNotices({ mayRun: () => mayRun, mayOpen: async () => true, borrow, watched: () => false, tell: () => undefined })
  notices.choose('sound')
  await vi.advanceTimersByTimeAsync(0)
  expect(borrow).toHaveBeenCalledTimes(1)
  if (why === 'it may no longer run') mayRun = false
  else notices.choose('off')
  const giveBack = vi.fn()
  opens({ track: {} as MediaStreamTrack, giveBack })
  await vi.advanceTimersByTimeAsync(0)
  expect(giveBack).toHaveBeenCalledTimes(1)
  expect(notices.here.value.microphone).toBe(false)
  expect(own.use.mock.calls.filter(([, track]) => track)).toEqual([])
})

it.each([['on a hidden page, it is no trouble', true], ['on a page that shows, it is', false]])('when the microphone stops %s', async (_what, hidden) => {
  let mayRun = true
  let stops!: (renewed: boolean) => void
  const borrow = vi.fn(async (_kind: string, gone: typeof stops): Promise<Copy> => {
    stops = gone
    return { track: {} as MediaStreamTrack, giveBack: vi.fn() }
  })
  const notices = useRoomNotices({ mayRun: () => mayRun, mayOpen: async () => true, borrow, watched: () => false, tell: () => undefined })
  notices.choose('sound')
  await vi.advanceTimersByTimeAsync(0)
  own.state({ hears: true, sees: false })
  expect(notices.here.value).toMatchObject({ microphone: true, hears: true })
  // The browser takes it from a hidden page, sometimes before the page hears that it is hidden.
  mayRun = !hidden
  stops(false)
  mayRun = true
  expect(notices.here.value).toMatchObject({ microphone: false, hears: hidden ? null : false })
  notices.choose('off')
})
