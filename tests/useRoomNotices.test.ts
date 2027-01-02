// @vitest-environment happy-dom
import { effectScope } from 'vue'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'

const own = vi.hoisted(() => ({ use: vi.fn(), relearn: vi.fn(), lookAfresh: vi.fn(), backOnline: vi.fn(), stop: vi.fn(), state: (_state: object): void => undefined }))
vi.mock('../utils/roomNotice/roomNotice', () => ({ createRoomNotice: ({ onState }: { onState: (state: object) => void }) => { own.state = onState; return own } }))

import { noticeSign } from '../utils/roomNotice/noticeSign'
import { OFF_HERE_STORAGE_KEY, useRoomNotices } from '../composables/useRoomNotices'
import type { Copy } from '../utils/nurseryCapture'

// The rest, with the real owner of the camera and microphone: idlePublisher.test.ts.

beforeEach(() => { vi.useFakeTimers(); vi.clearAllMocks() })
afterEach(() => vi.useRealTimers())

it.each(['the last phone chose Off', 'it may no longer run'])('hands back a microphone that opens after %s, and doesn’t listen to it', async why => {
  let mayRun = true
  let opens!: (copy: Copy) => void
  const borrow = vi.fn(() => new Promise<Copy>(resolve => { opens = resolve }))
  const notices = useRoomNotices({ mayRun: () => mayRun, mayOpen: async () => true, borrow, watched: () => false, ownVoice: () => false, tell: async () => 'told' })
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
  const notices = useRoomNotices({ mayRun: () => mayRun, mayOpen: async () => true, borrow, watched: () => false, ownVoice: () => false, tell: async () => 'told' })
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

describe('turned off by hand', () => {
  const stored = new Map<string, string>()
  /** Storage that answers as told, one look at a time. */
  const storage = { reads: [] as ('fails' | 'answers')[], writes: true, getItem: vi.fn(), setItem: vi.fn(), removeItem: vi.fn() }
  const start = () => {
    const scope = effectScope()
    onTestFinished(() => scope.stop())
    const notices = scope.run(() => useRoomNotices({ mayRun: () => true, mayOpen: async () => true, borrow: async () => ({ track: {} as MediaStreamTrack, giveBack: vi.fn() }), watched: () => false, ownVoice: () => false, tell: async () => 'told' }))!
    notices.choose('sound')
    return { notices, scope }
  }
  beforeEach(() => {
    stored.clear()
    Object.assign(storage, { reads: [], writes: true })
    const written = (change: () => void) => { if (!storage.writes) throw new Error('locked'); change() }
    storage.getItem.mockImplementation((key: string) => { if (storage.reads.shift() === 'fails') throw new Error('locked'); return stored.get(key) ?? null })
    storage.setItem.mockImplementation((key: string, value: string) => written(() => stored.set(key, value)))
    storage.removeItem.mockImplementation((key: string) => written(() => stored.delete(key)))
    vi.stubGlobal('localStorage', storage)
  })
  afterEach(() => vi.unstubAllGlobals())

  it('is read with one look, so that a second one that fails can’t turn it on', async () => {
    stored.set(OFF_HERE_STORAGE_KEY, '1')
    storage.reads = ['answers', 'fails']
    const { notices } = start()
    expect(storage.getItem).toHaveBeenCalledTimes(1)
    expect(notices.switchHere.value).toBe('off')
    expect(notices.report.value).toBe('off')
  })

  it('tells phones “off” while storage can’t be read', () => {
    storage.reads = ['fails']
    expect(start().notices.report.value).toBe('off')
  })

  it('a tap that couldn’t be saved is, once storage works, though it was read well', async () => {
    const first = start()
    storage.writes = false
    first.notices.turnHere(false)
    expect(first.notices.offForgotten.value).toBe(true)
    storage.writes = true
    await vi.advanceTimersByTimeAsync(1_000)
    expect(first.notices.offForgotten.value).toBe(false)
    expect(stored.get(OFF_HERE_STORAGE_KEY)).toBe('1')
  })

  it('says that alerts stopped, and not where they are turned off here anyway', () => {
    const { notices } = start()
    notices.lapse()
    expect(notices.choice.value).toBe('off')
    expect(notices.report.value).toBe('stopped')
    expect(noticeSign(notices.here.value, true)).toBe('Alerts stopped. This iPad couldn’t reach RiseLight.')
    notices.choose('sound')
    expect(noticeSign(notices.here.value, true)).toMatch('Alerts are starting up.')
    notices.choose('off')
    notices.lapse()
    expect(noticeSign(notices.here.value, true)).toBeNull()
  })

  it.each([[false, 'off'], [true, 'on']] as const)('the last tap is saved once storage answers: turned on %s', async (on, after) => {
    if (on) stored.set(OFF_HERE_STORAGE_KEY, '1')
    storage.reads = ['fails']
    storage.writes = false
    const first = start()
    first.notices.turnHere(!on)
    first.notices.turnHere(on)
    await vi.advanceTimersByTimeAsync(5_000)
    expect(first.notices.offForgotten.value).toBe(!on)
    storage.writes = true
    await vi.advanceTimersByTimeAsync(1_000)
    expect(first.notices.offForgotten.value).toBe(false)
    const writes = () => storage.setItem.mock.calls.length + storage.removeItem.mock.calls.length
    const before = writes()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(writes()).toBe(before)
    first.scope.stop()
    expect(start().notices.switchHere.value).toBe(after)
  })
})
