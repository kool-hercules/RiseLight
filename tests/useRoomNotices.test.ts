// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const own = vi.hoisted(() => ({ use: vi.fn(), relearn: vi.fn(), stop: vi.fn() }))
vi.mock('../utils/roomNotice/roomNotice', () => ({ createRoomNotice: () => own }))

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
