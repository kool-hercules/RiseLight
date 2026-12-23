// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// A stand-in for the Web Audio player: tests drive its context state.
const player = vi.hoisted(() => {
  let current: string | null = null
  let playing = false
  let listener: ((state: string) => void) | null = null
  return {
    resumeResult: false,
    play: vi.fn(async (id: string) => { current = id; playing = true; return true }),
    isPlayingOverride: null as boolean | null,
    isPlaying: () => player.isPlayingOverride ?? playing,
    currentId: () => current,
    stop: vi.fn(async () => { current = null; playing = false }),
    fadeOutAndStop: vi.fn(async () => { current = null; playing = false }),
    resume: vi.fn(async () => player.resumeResult),
    onStateChange: (callback: (state: string) => void) => { listener = callback },
    setVolume: vi.fn(),
    prime: vi.fn(async () => true),
    emit: (state: string) => listener?.(state)
  }
})
vi.mock('../utils/ambient', async original => ({
  ...await original<typeof import('../utils/ambient')>(),
  createAmbientPlayer: () => player
}))

const MINUTE = 60_000

const freshAmbient = async () => {
  vi.resetModules()
  const { useAmbient } = await import('../composables/useAmbient')
  return useAmbient()
}

// The OS interrupts audio and the context will not resume without a tap.
const interrupt = async () => {
  player.resumeResult = false
  player.emit('interrupted')
  await vi.waitFor(() => expect(player.resume).toHaveBeenCalled())
  await Promise.resolve()
}

beforeEach(() => {
  vi.useFakeTimers()
  window.localStorage.clear()
  vi.clearAllMocks()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('useAmbient sleep timer across an interruption', () => {
  it('restarting the interrupted sound keeps the time already played', async () => {
    const ambient = await freshAmbient()
    ambient.setSleepTimer(45)
    await ambient.selectSound('white')
    const endsAt = ambient.sleepTimerEndsAt.value
    expect(endsAt).not.toBeNull()

    vi.advanceTimersByTime(40 * MINUTE)
    await interrupt()
    expect(ambient.interruptedSound.value).toBe('white')

    await ambient.selectSound('white')
    expect(ambient.sleepTimerEndsAt.value).toBe(endsAt)
    vi.advanceTimersByTime(5 * MINUTE)
    expect(ambient.isPlaying.value).toBe(false)
    expect(player.fadeOutAndStop).toHaveBeenCalled()
  })

  it('keeps that time when the first restart is blocked and a later tap restarts it', async () => {
    const ambient = await freshAmbient()
    ambient.setSleepTimer(45)
    await ambient.selectSound('white')
    const endsAt = ambient.sleepTimerEndsAt.value
    vi.advanceTimersByTime(40 * MINUTE)
    await interrupt()

    // No gesture yet: play() reports blocked and nothing plays.
    player.play.mockImplementationOnce(async () => false)
    player.isPlayingOverride = false
    await ambient.selectSound('white')
    player.isPlayingOverride = null
    vi.advanceTimersByTime(MINUTE)

    await ambient.selectSound('white')
    expect(ambient.sleepTimerEndsAt.value).toBe(endsAt)
  })

  it('a different sound gets a fresh timer', async () => {
    const ambient = await freshAmbient()
    ambient.setSleepTimer(45)
    await ambient.selectSound('white')
    vi.advanceTimersByTime(40 * MINUTE)
    await interrupt()

    await ambient.selectSound('pink')
    expect(ambient.sleepTimerEndsAt.value).toBe(Date.now() + 45 * MINUTE)
  })
})
