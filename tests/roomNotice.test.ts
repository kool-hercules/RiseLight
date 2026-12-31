// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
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
  const notice = createRoomNotice({ watched: () => false, tell: () => undefined, onState: next => { state = next } })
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
