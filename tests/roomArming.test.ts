// @vitest-environment happy-dom
import { enableAutoUnmount, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { nextTick, ref } from 'vue'

// Whether a room on the home Wi-Fi has its alarm, and says Live only for real
// sound: on its own (the page), and as one of two (RoomTile).

const room = vi.hoisted(() => ({ home: null as unknown as { value: boolean }, state: null as unknown as { value: string }, capture: null as unknown as { value: string | null }, nativeAudio: false, native: null as unknown as { value: unknown }, video: null as unknown as { value: boolean }, sound: null as unknown as { value: boolean }, blocked: null as unknown as { value: boolean }, muted: null as unknown as { value: boolean }, enableAudio: null as unknown as () => Promise<void>, hold: null as unknown as { value: unknown }, silent: false, bytes: 0, peak: 0.1 as number | null, arriving: true }))
vi.mock('@zxing/browser', () => ({ BrowserQRCodeReader: class {} }))
vi.mock('../composables/useMonitorFamily', () => ({ useMonitorFamily: () => ({}) }))
vi.mock('../composables/useMonitorViewer', () => ({
  useMonitorViewer: () => {
    const nothing = () => vi.fn(async () => undefined)
    return {
      credential: ref({ deviceId: 'v', secret: 's', role: 'viewer', monitorId: 'm', householdId: 'h', displayName: 'Parent' }),
      credentialReady: ref(true), nurseryId: ref('m'), nurseryName: ref('Maya'), severalNurseries: ref(false),
      nurseryUnavailable: ref(false), nurseryRemoved: ref(false), state: room.state, error: ref(null), muted: room.muted,
      audioBlocked: room.blocked, talkLine: () => null, hush: () => undefined, talks: ref(null), soundHold: room.hold, soundLevel: async () => .01, nurseryCapture: room.capture, videoAvailable: room.video, soundAvailable: room.sound, homeStreaming: room.home, homeOnly: ref(false), picture: ref('moving'),
      nativeAudio: room.nativeAudio, nativeStatus: room.native, nativeError: ref(null), nativeAudioStopped: ref(false), nativeCantStart: ref(false), backgroundSound: ref(true),
      accessRemovedMessage: 'removed',
      switchNursery: nothing(), resumePicture: nothing(), loadCredential: nothing(), connect: nothing(), disconnect: nothing(), tellRoom: nothing(), listenToRoom: nothing(), setVideoElement: nothing(),
      setAudioElement: nothing(), setMuted: nothing(), setBackgroundSound: nothing(), enableAudio: () => room.enableAudio(),
      soundReceived: async () => ({ bytes: room.arriving ? room.bytes += 100 : room.bytes, peak: room.peak, speaker: { plays: !room.silent, silent: room.silent } })
    }
  }
}))
vi.mock('../utils/monitorApi', async original => ({
  ...await original<typeof import('../utils/monitorApi')>(), getNurseries: vi.fn(async () => ({}))
}))

class Context {
  static ringing = 0
  static allowed = true
  static last: Context
  state = Context.allowed ? 'running' : 'suspended'
  sampleRate = 8_000
  get currentTime() { return performance.now() / 1_000 }
  destination = {}
  onstatechange: (() => void) | null = null
  constructor() { Context.last = this }
  set(state: string) { this.state = state; this.onstatechange?.() }
  async resume() { if (Context.allowed) this.set('running') }
  async close() {}
  createBuffer() { return { copyToChannel: () => undefined } }
  createGain() { return { gain: { setValueAtTime: () => undefined, linearRampToValueAtTime: () => undefined }, connect: () => undefined, disconnect: () => undefined } }
  createBufferSource() { return { connect: () => undefined, disconnect: () => undefined, start: () => { Context.ringing++ }, stop: () => { Context.ringing-- } } }
}

import Monitor from '../pages/monitor.vue'
import RoomTile from '../components/monitor/RoomTile.vue'

const page = () => mount(Monitor, { global: { stubs: { NuxtLink: { template: '<a><slot /></a>' } } } })
const tile = () => mount(RoomTile, { props: { nursery: { id: 'm', displayName: 'Maya' }, off: false, chosen: true, size: 'half' as const, others: [], place: 0 } })
/** The line about the ring, which opens the switch and the list. */
const openRing = (view: { get: ReturnType<typeof page>['get'] }) => view.get('[data-testid=ring-line]').trigger('click')
/** Whether it offers to stop a ring. */
const stops = (view: { find: ReturnType<typeof page>['find'] }) => view.find('.room-alarm__stop, .room-tile__stop').exists()
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms)

enableAutoUnmount(afterEach)
beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal('AudioContext', Context)
  Context.ringing = 0
  Context.allowed = true
  room.nativeAudio = false
  room.sound = ref(true)
  room.video = ref(true)
  room.native = ref(null)
  room.blocked = ref(false)
  room.hold = ref(null)
  room.muted = ref(false)
  room.enableAudio = vi.fn(async () => { room.blocked.value = false })
  localStorage.clear()
  // As someone who turned the ring on; what the page is like without is below.
  localStorage.setItem('riselight-lost-sound-ring-v1', 'on')
  room.home = ref(false)
  room.state = ref('connecting')
  room.capture = ref(null)
  Object.assign(room, { bytes: 0, peak: 0.1, arriving: true, silent: false })
})
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals() })
const play = async (home: boolean) => {
  room.home.value = home
  room.state.value = 'connected'
  await nextTick()
}

it('counts the losses in sight, and lists them with their times, also after the page is opened again', async () => {
  const first = page()
  await play(true)
  await pass(5_000)
  expect(first.text()).not.toContain('Sound was lost')
  room.arriving = false
  await pass(20_000)
  room.arriving = true
  await pass(3_000)
  expect(first.text()).toContain('Sound was lost once in the last 24 hours')
  await openRing(first)
  expect(first.text()).toMatch(/no sound for (1[789]|2\d) s/)
  first.unmount()
  room.home = ref(false)
  room.state = ref('connecting')
  const again = page()
  await play(true)
  expect(again.text()).toContain('Sound was lost once in the last 24 hours')
  await openRing(again)
  expect(again.text().match(/page opened/g)).toHaveLength(2)
})

describe.each([['on its own', page], ['as one of two', tile]] as const)('a room %s', (_, show) => {
  it.each([['the home Wi-Fi', true], ['LiveKit', false]])('rings after 2 minutes without sound, on %s', async (_, home) => {
    const view = show()
    await play(home)
    await pass(5_000)
    expect(view.text()).toContain('Live')
    room.arriving = false
    await pass(35_000)
    expect(view.text()).toMatch(/no sound (from Maya )?since/i)
    await pass(80_000)
    expect(Context.ringing).toBe(0)
    await pass(12_000)
    expect(Context.ringing).toBe(1)
    expect(stops(view)).toBe(true)
  })

  it('has none on LiveKit for a room never heard, until its sound is here and may play', async () => {
    room.arriving = false
    room.sound.value = false
    const view = show()
    await play(false)
    await pass(120_000)
    expect(Context.ringing).toBe(0)
    expect(stops(view)).toBe(false)
    // A track the browser holds back: the message over the picture says so instead.
    room.blocked.value = true
    room.sound.value = true
    await pass(120_000)
    expect(Context.ringing).toBe(0)
    // The parent turned it on, and still nothing comes.
    room.blocked.value = false
    await pass(115_000)
    expect(Context.ringing).toBe(0)
    await pass(10_000)
    expect(Context.ringing).toBe(1)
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
    await pass(80_000)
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

it.each([['on its own', page, false], ['as one of two', tile, false], ['on its own', page, true], ['as one of two', tile, true]] as const)('leaves the alarm to the iPhone app where that plays the sound, %s', async (_, show, home) => {
  room.nativeAudio = true
  show()
  await play(home)
  await pass(5_000)
  room.arriving = false
  await pass(200_000)
  expect(Context.ringing).toBe(0)
})

it('says that sound was lost, not that it is still to come, once the room was heard', async () => {
  room.arriving = false
  const view = page()
  await play(false)
  await pass(3_000)
  expect(view.text()).toContain('no sound yet')
  room.arriving = true
  await pass(5_000)
  expect(view.text()).toContain('Live')
  room.arriving = false
  await pass(6_000)
  expect(view.text()).toContain('Connected · no sound')
  expect(view.text()).not.toContain('no sound yet')
})

it('says plainly, without covering the picture, that a browser without Web Audio has no alarm', async () => {
  vi.stubGlobal('AudioContext', undefined)
  const view = page()
  await play(true)
  await pass(5_000)
  expect(view.get('.room-alarm__unable').text()).toContain('No alarm')
  expect(view.find('[data-testid=tap-to-listen]').exists()).toBe(false)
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

// A moving picture looks as if all were well, so silence must be impossible to miss.
describe('while this phone plays nothing', () => {
  const over = (view: ReturnType<typeof page>) => view.find('[data-testid=tap-to-listen]')

  it.each([['LiveKit', false], ['the home Wi-Fi', true]])('says so next to the picture on %s, and one tap turns on the sound and the alarm', async (_, home) => {
    Context.allowed = false
    room.blocked.value = true
    const view = page()
    await play(home)
    for (let second = 0; second < 20; second++) {
      await pass(1_000)
      expect(view.text()).not.toContain('Live')
      expect(over(view).text()).toContain('Start listeningYou hear nothing until you tap')
    }
    expect(view.get('.room-strip').text()).toContain('no sound yet')
    expect(over(view).text()).toContain('the alarm can’t ring')
    expect(view.get('[data-testid=ring-line]').text()).toContain('No ring until you tap')
    Context.allowed = true
    await over(view).trigger('click')
    await pass(2_000)
    expect(room.enableAudio).toHaveBeenCalledTimes(1)
    expect(over(view).exists()).toBe(false)
    expect(view.get('.room-strip').text()).toContain('Live')
    room.arriving = false
    await pass(125_000)
    expect(Context.ringing).toBe(1)
  })

  it('says Muted, not Live, when the parent muted it', async () => {
    room.muted.value = true
    const view = page()
    await play(false)
    await pass(5_000)
    expect(view.get('.room-strip').text()).toContain('Muted')
    expect(view.text()).not.toContain('Live')
    expect(over(view).exists()).toBe(false)
  })

  it('has its alarm on LiveKit when the parent muted it before the first tap on the message', async () => {
    Context.allowed = false
    room.blocked.value = true
    const view = page()
    await play(false)
    await pass(3_000)
    room.muted.value = true
    await pass(1_000)
    // A tap on Mute is one too, but where it isn't enough the page says so.
    expect(over(view).text()).toContain('The alarm can’t ring yet')
    Context.allowed = true
    document.body.click()
    await pass(1_000)
    expect(over(view).exists()).toBe(false)
    room.arriving = false
    await pass(125_000)
    expect(Context.ringing).toBe(1)
  })

  it('has it for the room of two that isn\'t chosen, too', async () => {
    room.blocked.value = true
    const view = tile()
    await view.setProps({ chosen: false })
    await play(false)
    await pass(3_000)
    room.arriving = false
    await pass(125_000)
    expect(Context.ringing).toBe(1)
  })

  it('says next to the picture that the alarm can\'t ring, muted too', async () => {
    Context.allowed = false
    room.muted.value = true
    const view = page()
    await play(true)
    await pass(3_000)
    expect(over(view).text()).toContain('The alarm can’t ring yet. Tap to turn it on')
    Context.allowed = true
    await over(view).trigger('click')
    await pass(1_000)
    expect(over(view).exists()).toBe(false)
  })

  it('brings it back when a call or a lock takes the sound away later', async () => {
    const view = page()
    await play(true)
    await pass(5_000)
    expect(over(view).exists()).toBe(false)
    Context.allowed = false
    Context.last.set('interrupted')
    await nextTick()
    expect(over(view).text()).toContain('Start listeningYou hear nothing until you tap')
    expect(view.text()).not.toContain('Live')
  })

  it('says No sound on LiveKit when a track is there with nothing in it', async () => {
    room.arriving = false
    const view = page()
    await play(false)
    for (let second = 0; second < 8; second++) {
      await pass(1_000)
      expect(view.text()).not.toContain('Live')
    }
    expect(view.text()).toContain('No sound from Maya')
  })

  it.each([false, true])('is not Live once the iPad says its microphone failed or waits for Allow (home Wi-Fi: %s)', async home => {
    const view = page()
    await play(home)
    await pass(3_000)
    expect(view.get('.room-strip').text()).toContain('Live')
    for (const said of ['failed', 'ask']) {
      room.capture.value = said
      await nextTick()
      expect(view.get('.room-strip').text()).not.toContain('Live')
    }
    await pass(6_000)
    expect(view.text()).toContain('Maya needs someone to tap Allow')
  })
})

// A phone's browser that reloads the page at night waits for a tap before it plays anything.
describe.each([['on its own', page], ['as one of two', tile]] as const)('a room %s that is lost', (_, show) => {
  const RED = /(No sound|Nothing heard) from Maya since/
  const losses = () => (JSON.parse(localStorage.getItem('riselight.monitor.soundLosses') ?? '[]') as { kind: string; from: number; until: number | null }[]).filter(({ kind }) => kind === 'lost')
  const open = async (blocked: boolean) => {
    Context.allowed = !blocked
    room.blocked.value = blocked
    const view = show()
    await play(false)
    await pass(6_000)
    return view
  }
  const tap = async (view: { findComponent: ReturnType<typeof page>['findComponent']; get: ReturnType<typeof page>['get'] }) => {
    Context.allowed = true
    if (show === page) await view.get('[data-testid=tap-to-listen]').trigger('click')
    else {
      document.body.click()
      await (view as unknown as ReturnType<typeof tile>).vm.enableAudio()
    }
  }
  /** As the viewer goes through a connection that drops and doesn't come back. */
  const drop = async (seconds: number, during: (second: number) => Promise<void> | void = () => undefined) => {
    room.arriving = room.sound.value = room.video.value = false
    for (let second = 0; second < seconds; second++) {
      room.state.value = ['reconnecting', 'connecting', 'offline', 'connecting'][second % 4]!
      await pass(1_000)
      await during(second + 1)
    }
  }
  const back = async () => {
    Object.assign(room, { arriving: true })
    room.sound.value = room.video.value = true
    room.state.value = 'connected'
    await pass(4_000)
  }

  it.each([['tapped before', 0], ['never tapped', null], ['tapped 10 s into it', 10], ['tapped 45 s into it', 45], ['tapped when the 2 minutes are over', 150]])('tells it at 30 s and lists it once, %s', async (_, tapAt) => {
    const view = await open(tapAt !== 0)
    const lostAt = Date.now()
    let rangAt: number | null = null
    await drop(170, async second => {
      if (second < 28) expect(view.text()).not.toMatch(RED)
      if (second > 33) expect(view.text()).toMatch(RED)
      if (Context.ringing) rangAt ??= second
      if (second === tapAt) await tap(view)
    })
    if (tapAt === null) expect(rangAt).toBe(null)
    else {
      expect(rangAt).toBeGreaterThanOrEqual(Math.max(118, tapAt))
      expect(rangAt).toBeLessThanOrEqual(Math.max(122, tapAt + 2))
    }
    expect(stops(view)).toBe(tapAt !== null)
    expect(losses()).toHaveLength(1)
    await back()
    expect(Context.ringing).toBe(0)
    expect(view.text()).not.toMatch(RED)
    const [loss, ...more] = losses()
    expect(more).toEqual([])
    expect(Math.abs(loss!.from - lostAt)).toBeLessThan(1_500)
    expect(Math.abs(loss!.until! - lostAt - 170_000)).toBeLessThan(3_500)
  })

  it('tells it while still connected, never tapped, and a tap then rings from its first moment', async () => {
    const view = await open(true)
    room.arriving = false
    await pass(35_000)
    expect(view.text()).toMatch(RED)
    await pass(60_000)
    expect(Context.ringing).toBe(0)
    await tap(view)
    await pass(20_000)
    expect(Context.ringing).toBe(0)
    expect(view.text()).toMatch(RED)
    await pass(10_000)
    expect(Context.ringing).toBe(1)
    expect(losses()).toHaveLength(1)
  })

  it('offers nothing to stop on the home Wi-Fi while the ring waits for a tap, and rings right after it', async () => {
    Context.allowed = false
    room.blocked.value = true
    const view = show()
    await play(true)
    await pass(6_000)
    room.arriving = false
    await pass(135_000)
    expect(view.text()).toMatch(RED)
    expect(stops(view)).toBe(false)
    await tap(view)
    await pass(2_000)
    expect(stops(view)).toBe(true)
    expect(Context.ringing).toBe(1)
  })

  it('shows no warning before the first tap for a reconnect of 25 s, and lists it', async () => {
    const view = await open(true)
    await drop(25, () => { expect(view.text()).not.toMatch(/No sound from|Nothing heard/) })
    await back()
    expect(view.text()).not.toMatch(/No sound from|Nothing heard/)
    expect(losses()).toHaveLength(1)
  })

  it('says after 30 s that nothing was heard where it can\'t connect at all, and rings for nothing', async () => {
    const view = show()
    await drop(200, second => {
      if (second < 28) expect(view.text()).not.toMatch(RED)
      if (second > 33) expect(view.text()).toContain('Nothing heard from Maya since')
    })
    expect(Context.ringing).toBe(0)
    expect(losses()).toEqual([])
    if (show === page) expect(view.get('[data-testid=ring-line]').text()).toContain('No ring for Maya until its sound comes')
  })
})

describe('the line at the top, for a room that sends no picture', () => {
  it.each([['the home Wi-Fi', true], ['LiveKit', false]])('says it is heard only while it is, on %s', async (_, home) => {
    room.video.value = false
    room.arriving = false
    const view = page()
    await play(home)
    await pass(3_000)
    expect(view.text()).toContain('waiting for nursery camera')
    room.arriving = true
    await pass(5_000)
    expect(view.text()).toContain('Sound only, no picture')
    expect(view.text()).not.toContain('waiting for nursery camera')
    room.muted.value = true
    await nextTick()
    expect(view.text()).toContain('Muted, no picture')
    room.arriving = false
    await pass(6_000)
    expect(view.text()).not.toMatch(/Sound only|Muted, no picture/)
    room.arriving = true
    room.muted.value = false
    room.video.value = true
    await pass(5_000)
    expect(view.text()).toContain('Live')
    expect(view.text()).not.toContain('no picture')
  })

  it('doesn\'t call a silent microphone or a blocked speaker sound', async () => {
    room.video.value = false
    const view = page()
    await play(false)
    await pass(5_000)
    room.blocked.value = true
    await nextTick()
    expect(view.text()).not.toContain('Sound only')
    room.blocked.value = false
    room.peak = 0
    await pass(60_000)
    expect(view.text()).not.toContain('Sound only')
  })

  it.each([
    ['hears this room', { nurseryPresent: true, nurseryId: 'm' }, true],
    ['is from before it named its room', { nurseryPresent: true }, true],
    ['hears nobody there', { nurseryPresent: false, nurseryId: 'm' }, false],
    ['still plays another room', { nurseryPresent: true, nurseryId: 'other' }, false],
    ['sounds its alarm', { nurseryPresent: true, nurseryId: 'm', alerting: true }, false]
  ])('in the iPhone app, when its native sound %s', async (_, native, heard) => {
    room.nativeAudio = true
    room.video.value = false
    room.native.value = { state: 'connected', muted: false, alerting: false, accessRemoved: false, ...native }
    const view = page()
    await play(false)
    await pass(1_000)
    expect(view.text().includes('Sound only, no picture')).toBe(heard)
    expect(view.text().includes('waiting for nursery camera')).toBe(!heard)
  })
})

describe.each([['on its own', page], ['as one of two', tile]] as const)('a room %s, while Allow waits for an answer on its iPad', (_, show) => {
  it.each([
    ['nothing arrives', () => { room.arriving = false }],
    ['its microphone gives only zeros', () => { room.peak = 0 }]
  ])('says so, not only that %s', async (_, lose) => {
    const view = show()
    await play(false)
    await pass(5_000)
    lose()
    await pass(20_000)
    expect(view.text()).not.toContain('tap Allow')
    room.capture.value = 'ask'
    await pass(6_000)
    expect(view.text()).toMatch(/needs someone to tap Allow/i)
    // The ring doesn't wait for the answer.
    await pass(110_000)
    expect(Context.ringing).toBe(1)
    expect(view.text()).toMatch(/no sound/i)
  })
})

describe.each([['on its own', page], ['as one of two', tile]] as const)('a room %s where nobody turned the ring on', (_, show) => {
  it('shows that the sound is gone, but does not ring', async () => {
    localStorage.setItem('riselight-lost-sound-ring-v1', 'off')
    const view = show()
    await play(true)
    await pass(5_000)
    room.arriving = false
    await pass(300_000)
    expect(view.text()).toMatch(/no sound/i)
    expect(stops(view)).toBe(false)
    expect(Context.ringing).toBe(0)
  })
})

describe('what the watching page says of its ring', () => {
  const ringBox = (view: ReturnType<typeof page>) => view.get('[data-testid=lost-sound-ring]')
  const off = () => localStorage.setItem('riselight-lost-sound-ring-v1', 'off')

  it('says that it can\'t notify, with the switch right there, and only the switch once that is on', async () => {
    off()
    const view = page()
    await play(true)
    await pass(2_000)
    expect(ringBox(view).text()).toContain('Ring off. No alert while the phone is locked')
    await openRing(view)
    expect(view.text()).toContain('can’t notify you')
    const toggle = view.get('[role=switch]')
    expect(toggle.attributes('aria-checked')).toBe('false')
    await toggle.trigger('click')
    await pass(3_000)
    expect(view.text()).toContain('Did you hear three beeps?')
    expect(localStorage.getItem('riselight-lost-sound-ring-v1')).toBe('on')
    expect(ringBox(view).text()).toBe('Rings after 2 min, only while this page is open›')
    await pass(20_000)
    expect(view.text()).not.toContain('Did you hear')
    await view.get('[role=switch]').trigger('click')
    expect(localStorage.getItem('riselight-lost-sound-ring-v1')).toBe('off')
  })

  it('says nothing about a ring that can\'t sound while it is off', async () => {
    off()
    Context.allowed = false
    const view = page()
    await play(true)
    await pass(5_000)
    expect(view.text()).not.toMatch(/alarm can’t ring|No alarm/)
    await openRing(view)
    await view.get('[role=switch]').trigger('click')
    await pass(3_000)
    expect(ringBox(view).text()).toContain('test beeps couldn’t play')
    expect(view.text()).toContain('the alarm can’t ring')
  })

  it('offers no switch once another tab has made this device a nursery', async () => {
    const view = page()
    await play(true)
    await pass(2_000)
    localStorage.setItem('riselight_riselight-monitor-credential-v1', JSON.stringify({ deviceId: 'n', secret: 's', role: 'monitor', monitorId: 'm', householdId: 'h', displayName: 'Maya' }))
    await pass(6_000)
    expect(ringBox(view).text()).toContain('this device is a nursery')
    expect(view.find('[role=switch]').exists()).toBe(false)
    localStorage.clear()
    await pass(6_000)
    expect(view.text()).not.toContain('this device is a nursery')
  })

  it('shows the switch in the iPhone app only for a build that has the setting', async () => {
    room.nativeAudio = true
    const view = page()
    await play(false)
    await pass(2_000)
    expect(view.find('[data-testid=lost-sound-ring]').exists()).toBe(false)
    room.native.value = { state: 'connected', lostSoundRing: false }
    await nextTick()
    await openRing(view)
    expect(view.find('[role=switch]').exists()).toBe(true)
    expect(view.text()).not.toContain('can’t notify you')
  })

  it('neither rings nor says that nothing is heard while a late first sound arrives', async () => {
    room.sound.value = false
    room.arriving = false
    const start = vi.spyOn(Context.prototype, 'createBufferSource')
    const view = page()
    await play(false)
    await pass(50_000)
    room.sound.value = true
    await nextTick()
    for (let at = 0; at < 2_000; at += 100) {
      await pass(100)
      expect(view.text()).not.toContain('Nothing heard')
    }
    room.arriving = true
    await pass(20_000)
    expect(view.text()).toContain('Live')
    expect(start).not.toHaveBeenCalled()
  })
})

describe.each([['on its own', page], ['as one of two', tile]] as const)('what is said of the sound of a room %s', (_, show) => {
  const live = (view: ReturnType<typeof page>) => view.get('.room-strip').text().includes('Live')
  /** Null while there is no switch. */
  const switchOf = (view: ReturnType<typeof page>) => { const found = view.find('.room-strip__mute'); return found.exists() ? found.text() : null }
  const listening = (view: ReturnType<typeof page>) => view.find('[data-testid=listening]').exists()
  const NOT_CONNECTED = ['disabled', 'connecting', 'asleep', 'switching', 'reconnecting', 'offline', 'error']

  it.each(NOT_CONNECTED)('never says Live or Listening while %s', async state => {
    const view = show() as ReturnType<typeof page>
    room.state.value = state
    await nextTick()
    expect(live(view) || listening(view)).toBe(false)
    await play(false)
    await pass(3_000)
    expect(live(view)).toBe(true)
    if (show === page) expect(listening(view)).toBe(true)
    expect(switchOf(view)).toBe('Mute')
    room.state.value = state
    // At once, not with the next look.
    await nextTick()
    for (let second = 0; second < 5; second++) {
      expect(live(view)).toBe(false)
      expect(listening(view)).toBe(false)
      await pass(1_000)
    }
  })

  it('starts over when the room was let go of and is opened again', async () => {
    const view = show() as ReturnType<typeof page>
    await play(false)
    await pass(3_000)
    room.state.value = 'disabled'
    await nextTick()
    room.arriving = false
    for (const state of ['connecting', 'connected', 'offline', 'connected']) {
      room.state.value = state
      await nextTick()
      expect(live(view) || listening(view)).toBe(false)
      await pass(6_000)
      expect(live(view) || listening(view)).toBe(false)
    }
    room.arriving = true
    await pass(3_000)
    expect(live(view)).toBe(true)
    if (show === page) expect(listening(view)).toBe(true)
    expect(switchOf(view)).toBe('Mute')
  })

  it('never says Live or Listening without a sound track, or held back by the browser', async () => {
    const view = show() as ReturnType<typeof page>
    await play(false)
    await pass(3_000)
    room.sound.value = false
    await nextTick()
    expect(live(view) || listening(view)).toBe(false)
    room.sound.value = true
    room.blocked.value = true
    await nextTick()
    expect(live(view) || listening(view)).toBe(false)
    expect(switchOf(view)).toBeNull()
  })
})

describe.each([['on its own', page], ['as one of two', tile]] as const)('a room %s whose sound arrives and can’t be played here', (_, show) => {
  /** The ring through a media element. */
  const element = { playing: 0, allowed: true }
  beforeEach(() => {
    Object.assign(element, { playing: 0, allowed: true })
    vi.stubGlobal('Audio', class {
      loop = false
      muted = false
      volume = 1
      paused = true
      async play() { if (!element.allowed) throw new Error('NotAllowedError'); if (this.paused) element.playing++; this.paused = false }
      pause() { if (!this.paused) element.playing--; this.paused = true }
    })
  })
  const goDeaf = async () => {
    room.silent = true
    room.hold.value = { taken: false, again: false, tap: true, broken: true, oneRoom: true }
    room.blocked.value = true
    await nextTick()
  }

  it('says so at 30 s, and rings at 2 minutes in both ways there are, until sound has stayed', async () => {
    const view = show()
    await play(true)
    await pass(5_000)
    await goDeaf()
    await pass(28_000)
    expect(view.text()).not.toMatch(/no sound from maya since/i)
    await pass(4_000)
    expect(view.text()).toMatch(/no sound from maya since/i)
    await pass(86_000)
    expect([Context.ringing, element.playing]).toEqual([0, 0])
    await pass(5_000)
    expect([Context.ringing, element.playing]).toEqual([1, 1])
    expect(stops(view)).toBe(true)
    Object.assign(room, { silent: false })
    room.hold.value = null
    room.blocked.value = false
    await pass(15_000)
    expect([Context.ringing, element.playing]).toEqual([0, 0])
    expect(view.text()).not.toMatch(/no sound from maya since/i)
  })

  it('stops both with Stop', async () => {
    const view = show()
    await play(true)
    await pass(5_000)
    await goDeaf()
    await pass(125_000)
    expect([Context.ringing, element.playing]).toEqual([1, 1])
    await view.get('.room-alarm__stop, .room-tile__stop').trigger('click')
    await pass(30_000)
    expect([Context.ringing, element.playing]).toEqual([0, 0])
  })

  it('rings through the element alone where Web Audio may not', async () => {
    const view = show()
    await play(true)
    await pass(5_000)
    await goDeaf()
    Context.allowed = false
    Context.last.set('suspended')
    await pass(125_000)
    expect(element.playing).toBe(1)
    expect(stops(view)).toBe(true)
    view.unmount()
    expect(element.playing).toBe(0)
  })

  it('says that the alarm can’t ring where neither way is allowed, and rings with the tap', async () => {
    element.allowed = false
    const view = show()
    await play(true)
    await pass(5_000)
    await goDeaf()
    Context.allowed = false
    Context.last.set('suspended')
    await pass(125_000)
    expect(stops(view)).toBe(false)
    if (show === page) expect(view.get('[data-testid=tap-to-listen]').text()).toContain('the alarm can’t ring')
    element.allowed = true
    document.body.click()
    await pass(100)
    expect(element.playing).toBe(1)
    expect(stops(view)).toBe(true)
  })

  it('never plays the second ring for a loss of any other kind', async () => {
    show()
    await play(true)
    await pass(5_000)
    room.arriving = false
    await pass(130_000)
    expect([Context.ringing, element.playing]).toEqual([1, 0])
  })
})

// tests/twoRooms.test.ts expects the same words of two rooms.
it.each([
  ['only this room can’t be played', { taken: false, again: false, tap: false, oneRoom: true }, 'Rings after 2 min, but you may not hear it here', 'you may not hear the alarm'],
  ['something took the sound', { taken: true, again: false, tap: false }, 'No ring while the sound is interrupted', 'the alarm can’t ring']
])('promises no ring that may not be heard, when %s', async (_, hold, line, words) => {
  const view = page()
  await play(true)
  await pass(3_000)
  room.hold.value = hold
  room.blocked.value = true
  await pass(1_000)
  expect(view.get('[data-testid=ring-line]').text()).toContain(line)
  expect(view.get('[data-testid=tap-to-listen]').text()).toContain(words)
})
