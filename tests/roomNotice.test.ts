// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
const light = vi.hoisted(() => ({ dark: false, moves: false }))
vi.mock('../utils/roomNotice/motionRule', async original => ({
  ...await original<typeof import('../utils/roomNotice/motionRule')>(),
  createMotionRule: () => ({ look: () => undefined, forgetRecent: () => undefined, moves: () => light.moves, dark: () => light.dark })
}))
vi.mock('../utils/frameCount', () => ({ createFrameCount: () => ({ follow: () => undefined, stop: () => undefined, frames: () => performance.now() }) }))

import { createRoomNotice, type NoticeState } from '../utils/roomNotice/roomNotice'

// Listening for real is in e2e/roomNotice.spec.ts. Here the sound is made up, for what depends on the moment.

class Sound {
  state = 'running'
  sampleRate = 48_000
  get currentTime() { return performance.now() / 1_000 }
  createMediaStreamSource() { return { connect: () => undefined } }
  createBiquadFilter() { return { type: '', frequency: { value: 0 }, Q: { value: 0 }, connect: () => undefined } }
  createAnalyser() {
    return { fftSize: 0, getFloatTimeDomainData: (samples: Float32Array) => { for (let at = 0; at < samples.length; at++) samples[at] = 0.001 * Math.sin(at) } }
  }
  async close() { /* Nothing to close. */ }
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal('AudioContext', Sound)
  vi.stubGlobal('MediaStream', class {})
})
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals() })

it('doesn’t take what the last microphone gave for proof that the next one hears', async () => {
  let state!: NoticeState
  const notice = createRoomNotice({ watched: () => false, tell: async () => true, onState: next => { state = next } })
  const track = (muted: boolean) => ({ readyState: 'live', muted }) as MediaStreamTrack
  notice.use('audio', track(false))
  await vi.advanceTimersByTimeAsync(10_000)
  expect(state.hears).toBe(true)
  notice.use('audio', track(true))
  expect(state.hears).toBeNull()
  await vi.advanceTimersByTimeAsync(3_000)
  expect(state.hears).toBeNull()
  await vi.advanceTimersByTimeAsync(10_000)
  expect(state.hears).toBe(false)
  notice.stop()
})

it('says that the light changed only once that has lasted a minute, but at once at first', async () => {
  const states: NoticeState['sees'][] = []
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage: () => undefined, getImageData: () => ({ data: new Uint8ClampedArray(160 * 90 * 4) }) } as never)
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined)
  vi.spyOn(HTMLMediaElement.prototype, 'readyState', 'get').mockReturnValue(4)
  vi.spyOn(HTMLMediaElement.prototype, 'srcObject', 'set').mockReturnValue(undefined)
  const tell = vi.fn(async () => true)
  Object.assign(light, { dark: true, moves: false })
  const notice = createRoomNotice({ watched: () => false, tell, onState: ({ sees }) => { if (states.at(-1) !== sees) states.push(sees) } })
  notice.use('video', { readyState: 'live', muted: false } as MediaStreamTrack)
  await vi.advanceTimersByTimeAsync(10_000)
  expect(states).toEqual([null, 'dark'])
  // Dusk: it changes every 20 seconds for an hour.
  for (let change = 0; change < 180; change++) {
    light.dark = !light.dark
    await vi.advanceTimersByTimeAsync(20_000)
  }
  expect(states).toEqual([null, 'dark'])
  light.dark = false
  await vi.advanceTimersByTimeAsync(55_000)
  expect(states).toEqual([null, 'dark'])
  // What moves is told all the same.
  light.moves = true
  await vi.advanceTimersByTimeAsync(1_000)
  expect(tell).toHaveBeenCalledWith('motion')
  await vi.advanceTimersByTimeAsync(10_000)
  expect(states).toEqual([null, 'dark', true])
  notice.stop()
})
