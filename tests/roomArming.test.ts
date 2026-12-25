// @vitest-environment happy-dom
import { enableAutoUnmount, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { nextTick, ref } from 'vue'

// Whether a room on the home Wi-Fi has its alarm, and says Live only for real
// sound: on its own (the page), and as one of two (RoomTile).

const room = vi.hoisted(() => ({ home: null as unknown as { value: boolean }, state: null as unknown as { value: string }, capture: null as unknown as { value: string | null }, bytes: 0, peak: 0.1 as number | null, arriving: true }))
vi.mock('@zxing/browser', () => ({ BrowserQRCodeReader: class {} }))
vi.mock('../composables/useMonitorFamily', () => ({ useMonitorFamily: () => ({}) }))
vi.mock('../composables/useMonitorViewer', () => ({
  useMonitorViewer: () => {
    const nothing = () => vi.fn(async () => undefined)
    return {
      credential: ref({ deviceId: 'v', secret: 's', role: 'viewer', monitorId: 'm', householdId: 'h', displayName: 'Parent' }),
      credentialReady: ref(true), nurseryId: ref('m'), nurseryName: ref('Maya'), severalNurseries: ref(false),
      nurseryUnavailable: ref(false), nurseryRemoved: ref(false), state: room.state, error: ref(null), muted: ref(false),
      audioBlocked: ref(false), nurseryCapture: room.capture, videoAvailable: ref(true), soundAvailable: ref(true), homeStreaming: room.home, picture: ref('moving'),
      nativeAudio: false, nativeStatus: ref(null), nativeError: ref(null), nativeAudioStopped: ref(false), backgroundSound: ref(true),
      accessRemovedMessage: 'removed', listenBoost: ref('louder'),
      switchNursery: nothing(), resumePicture: nothing(), loadCredential: nothing(), connect: nothing(), disconnect: nothing(), setVideoElement: nothing(),
      setAudioElement: nothing(), setMuted: nothing(), setBackgroundSound: nothing(), enableAudio: nothing(), setListenBoost: nothing(),
      soundReceived: async () => ({ bytes: room.arriving ? room.bytes += 100 : room.bytes, peak: room.peak })
    }
  }
}))
vi.mock('../utils/monitorApi', async original => ({
  ...await original<typeof import('../utils/monitorApi')>(), getNurseries: vi.fn(async () => ({}))
}))

class Context {
  static ringing = 0
  state = 'running'
  sampleRate = 8_000
  currentTime = 0
  destination = {}
  async resume() {}
  async close() {}
  createBuffer() { return { copyToChannel: () => undefined } }
  createGain() { return { gain: { setValueAtTime: () => undefined, linearRampToValueAtTime: () => undefined }, connect: () => undefined, disconnect: () => undefined } }
  createBufferSource() { return { connect: () => undefined, disconnect: () => undefined, start: () => { Context.ringing++ }, stop: () => { Context.ringing-- } } }
}

import Monitor from '../pages/monitor.vue'
import RoomTile from '../components/monitor/RoomTile.vue'

const page = () => mount(Monitor, { global: { stubs: { NuxtLink: { template: '<a><slot /></a>' } } } })
const tile = () => mount(RoomTile, { props: { nursery: { id: 'm', displayName: 'Maya' }, off: false, chosen: true, boost: 'normal' as never, size: 'half' as const, others: [], place: 0 } })
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms)

enableAutoUnmount(afterEach)
beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal('AudioContext', Context)
  Context.ringing = 0
  localStorage.clear()
  room.home = ref(false)
  room.state = ref('connecting')
  room.capture = ref(null)
  Object.assign(room, { bytes: 0, peak: 0.1, arriving: true })
})
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals() })
const play = async (home: boolean) => {
  room.home.value = home
  room.state.value = 'connected'
  await nextTick()
}

it('lists the losses with their times, also after the page is opened again', async () => {
  const first = page()
  await play(true)
  await pass(5_000)
  expect(first.text()).toContain('Sound losses in the last 24 hours: 0')
  room.arriving = false
  await pass(20_000)
  room.arriving = true
  await pass(3_000)
  expect(first.text()).toContain('Sound losses in the last 24 hours: 1')
  expect(first.text()).toMatch(/no sound for (1[789]|2\d) s/)
  first.unmount()
  room.home = ref(false)
  room.state = ref('connecting')
  const again = page()
  await play(true)
  expect(again.text()).toContain('Sound losses in the last 24 hours: 1')
  expect(again.text().match(/page opened/g)).toHaveLength(2)
})

describe.each([['on its own', page], ['as one of two', tile]] as const)('a room %s', (_, show) => {
  it('has an alarm that rings after half a minute without sound, on the home Wi-Fi', async () => {
    const view = show()
    await play(true)
    await pass(5_000)
    expect(view.text()).toContain('Live')
    room.arriving = false
    await pass(25_000)
    expect(Context.ringing).toBe(0)
    await pass(12_000)
    expect(Context.ringing).toBe(1)
    expect(view.text()).toMatch(/Stop (Maya )?alarm/)
  })

  it('has none otherwise', async () => {
    const view = show()
    await play(false)
    await pass(5_000)
    room.arriving = false
    await pass(120_000)
    expect(Context.ringing).toBe(0)
    expect(view.text()).not.toMatch(/Stop (Maya )?alarm/)
  })

  it('never says Live, warns and rings for a microphone that was dead from the start', async () => {
    room.peak = 0
    const view = show()
    await play(true)
    for (let second = 0; second < 45; second++) {
      await pass(1_000)
      expect(view.text()).not.toContain('Live')
      if (second === 15) expect(view.text()).toContain('Microphone is silent')
      if (second === 15) expect(view.text()).toMatch(/no sound/i)
    }
    expect(Context.ringing).toBe(1)
  })

  it('says that only the camera is gone while the room is heard, and rings for nothing', async () => {
    const view = show()
    await play(true)
    room.capture.value = 'camera'
    await pass(60_000)
    expect(view.text()).toMatch(/camera stopped|Camera failed/)
    expect(view.text()).not.toMatch(/hear nothing|no picture or sound|microphone failed/i)
    expect(Context.ringing).toBe(0)
    room.capture.value = 'blocked'
    await pass(6_000)
    expect(view.text()).toMatch(/needs camera permission/i)
    room.capture.value = 'camera-blocked'
    await pass(6_000)
    expect(view.text()).toMatch(/camera is blocked|Camera blocked/)
  })

  it('neither warns nor rings for a very quiet room', async () => {
    room.peak = 5 / 32767
    const view = show()
    await play(true)
    await pass(10 * 60_000)
    expect(Context.ringing).toBe(0)
    expect(view.text()).toContain('Live')
    expect(view.text()).not.toMatch(/no sound from|: no sound/i)
  })
})

it.each(['camera', 'camera-blocked'])('says no sound, not only the camera, when the iPad says %s but nothing is heard', async capture => {
  const view = page()
  await play(true)
  await pass(5_000)
  room.capture.value = capture
  await pass(6_000)
  expect(view.text()).toMatch(/the camera (stopped|is blocked)/)
  room.arriving = false
  await pass(6_000)
  expect(view.text()).toContain('No sound from Maya')
  expect(view.text()).not.toMatch(/the camera (stopped|is blocked)/)
})
