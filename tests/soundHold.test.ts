// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { holdListenContext, listenContextPlays, listenHold, lookAtListenContext, releaseListenContext } from '../utils/listenContext'

// The page's one audio context, with something else on the phone taking its sound.

class Context {
  static last: Context
  state = 'running'
  onstatechange: (() => void) | null = null
  resumes = 0
  /** The clock stands still from here on. */
  stoodAt: number | null = null
  /** What a resume does. */
  onresume = (): void => this.to('running')
  constructor() { Context.last = this }
  get currentTime() { return this.stoodAt ?? performance.now() / 1_000 }
  to(state: string) { if (this.state !== state) { this.state = state; this.onstatechange?.() } }
  suspend = async () => { this.to('suspended') }
  resume = async () => { this.resumes++; this.onresume() }
  close = async () => undefined
}

const holder = {}
let seen: ReturnType<typeof vi.spyOn>
beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal('AudioContext', Context)
  seen = vi.spyOn(document, 'visibilityState', 'get')
  holdListenContext(holder, () => undefined)
})
afterEach(() => {
  releaseListenContext(holder)
  seen.mockRestore()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})
/** Passes the time, and gives how many tenths of a second the sound was said to play. */
const pass = async (seconds: number, each: () => void = () => undefined): Promise<number> => {
  let plays = 0
  for (let i = 0; i < seconds * 10; i++) {
    await vi.advanceTimersByTimeAsync(100)
    each()
    if (listenContextPlays() && !listenHold.value) plays++
  }
  return plays
}
const away = async (seconds: number, taken: () => void) => {
  seen.mockReturnValue('hidden')
  taken()
  await pass(seconds)
  seen.mockReturnValue('visible')
  lookAtListenContext()
}

describe('sound that something else takes', () => {
  it.each([['noticed while away', true], ['noticed only on the return', false]])('says nothing of sound that keeps stopping after glances away: %s', async (_, told) => {
    await pass(5)
    for (let i = 0; i < 4; i++) {
      await away(5, () => { if (told) Context.last.to('interrupted'); else Context.last.state = 'interrupted' })
      await pass(4)
      expect(listenHold.value).toBeNull()
      expect(listenContextPlays()).toBe(true)
      await pass(4)
    }
    // Taken in front of the parent, twice within a minute, it does.
    for (let i = 0; i < 2; i++) { Context.last.to('interrupted'); await pass(6) }
    expect(listenHold.value).toMatchObject({ again: true, plays: true })
  })

  it('believes no restart before the clock moves, and offers a tap', async () => {
    await pass(5)
    Context.last.stoodAt = Context.last.currentTime
    await pass(3)
    expect(await pass(87)).toBe(0)
    expect(listenHold.value).toMatchObject({ tap: true })
    expect(Context.last.resumes).toBeLessThan(12)
    Context.last.stoodAt = null
    await pass(40)
    expect(listenHold.value).toBeNull()
  })

  it('believes no clock that only jumps once at each restart', async () => {
    await pass(5)
    const context = Context.last
    context.stoodAt = context.currentTime
    context.onresume = () => { context.stoodAt! += 0.05; context.to('running') }
    await pass(3)
    expect(await pass(60)).toBe(0)
    expect(listenHold.value).toMatchObject({ tap: true })
  })

  it('asks less and less often when every success is taken away again', async () => {
    await pass(5)
    const context = Context.last
    let played = 0
    context.to('interrupted')
    await pass(300, () => {
      played = context.state === 'running' ? played + 1 : 0
      if (played > 20) context.to('interrupted')
    })
    expect(context.resumes).toBeGreaterThan(5)
    expect(context.resumes).toBeLessThan(30)
    expect(listenHold.value).toMatchObject({ again: true })
  })

  it('asks soon again once sound has stayed', async () => {
    await pass(5)
    const context = Context.last
    for (let i = 0; i < 5; i++) { context.to('interrupted'); await pass(20) }
    await pass(40)
    context.to('interrupted')
    await pass(4)
    expect(context.state).toBe('running')
  })
})
