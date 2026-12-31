// @vitest-environment happy-dom
import { enableAutoUnmount, mount } from '@vue/test-utils'
import { defineComponent, ref } from 'vue'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { useRoomAlarm } from '../composables/useRoomAlarm'
import { useLostSoundRing } from '../composables/useLostSoundRing'
import { LOST_SOUND_RING_KEY } from '../utils/lostSoundRing'
import { holdNursery } from '../utils/nurseryHere'
import { alarmFile, alarmWave, createAlarmRule, GRACE_MS } from '../utils/roomAlarm'
import { RING_AFTER_MS } from '../utils/soundEvidence'

const web = vi.hoisted(() => {
  class Context extends EventTarget {
    static all: Context[] = []
    static allowed = true
    state = 'suspended'
    sampleRate = 48_000
    frozenAt: number | null = null
    get currentTime() { return this.frozenAt ?? performance.now() / 1_000 }
    destination = {}
    onstatechange: (() => void) | null = null
    ringing = 0
    started = 0
    constructor() { super(); Context.all.push(this) }
    set(state: string) { this.state = state; this.onstatechange?.() }
    async resume() { if (Context.allowed) this.set('running') }
    async suspend() { this.set('suspended'); this.frozenAt = null }
    async close() { this.state = 'closed' }
    createBuffer() { return { copyToChannel: () => undefined } }
    createGain() { return { gain: { setValueAtTime: () => undefined, linearRampToValueAtTime: () => undefined }, connect: () => undefined, disconnect: () => undefined } }
    createBufferSource() {
      return { buffer: null, loop: false, connect: () => undefined, disconnect: () => undefined, start: () => { this.ringing++; this.started++ }, stop: () => { this.ringing-- } }
    }
  }
  return { Context }
})

describe('when the alarm rings', () => {
  const run = (rule: ReturnType<typeof createAlarmRule>, from: number, to: number, lost: boolean) => {
    let ringing = false
    for (let at = from; at <= to; at += 1_000) ringing = rule.look(lost, at)
    return ringing
  }
  it('rings until sound is back', () => {
    const rule = createAlarmRule(0)
    expect(run(rule, 1_000, 5_000, false)).toBe(false)
    expect(run(rule, 6_000, 3_600_000, true)).toBe(true)
    expect(rule.look(false, 3_601_000)).toBe(false)
  })
  it('gives the room a moment to be heard when the page was asleep', () => {
    const rule = createAlarmRule(0)
    run(rule, 1_000, 5_000, false)
    expect(run(rule, 600_000, 601_000, false)).toBe(false)
    expect(run(rule, 602_000, 602_000 + GRACE_MS - 1_000, true)).toBe(false)
    expect(rule.look(true, 602_000 + GRACE_MS)).toBe(true)
  })
  it('still rings where the browser looks only once a minute', () => {
    const rule = createAlarmRule(0)
    rule.look(false, 60_000)
    expect(rule.look(true, 120_000)).toBe(false)
    expect(rule.look(true, 180_000)).toBe(true)
  })
})

describe('after a sleep, for a ring the browser has not allowed yet', () => {
  it('gives a room that was long lost its moment again, after every sleep', () => {
    const rule = createAlarmRule(0)
    expect(rule.look(true, 1_000, false)).toBe(true)
    for (const woke of [600_000, 603_000 + 60_000]) {
      for (let at = woke; at < woke + GRACE_MS; at += 1_000) {
        expect(rule.look(true, at, false)).toBe(false)
        if (woke === 600_000 && at === 602_000) break
      }
    }
    expect(rule.look(true, 663_000 + GRACE_MS, false)).toBe(true)
  })
  it('never puts off one that is allowed, however far apart the looks are', () => {
    const rule = createAlarmRule(0)
    rule.look(true, 1_000, false)
    expect(rule.look(true, 60_000, false)).toBe(false)
    expect(rule.look(true, 120_000, true)).toBe(true)
    expect(rule.look(true, 180_000, true)).toBe(true)
  })
})

it('is a loud sound that never clips, and starts and ends without a click', () => {
  for (const pitch of [880, 1175]) {
    const wave = alarmWave(48_000, pitch)
    const loudest = wave.reduce((most, sample) => Math.max(most, Math.abs(sample)), 0)
    expect(loudest).toBeGreaterThan(0.5)
    expect(loudest).toBeLessThanOrEqual(1)
    expect([wave[0], wave.at(-1)]).toEqual([0, 0])
  }
})

enableAutoUnmount(afterEach)

describe("a room's alarm on the page", () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.stubGlobal('AudioContext', web.Context)
    web.Context.all = []
    web.Context.allowed = true
    localStorage.setItem(LOST_SOUND_RING_KEY, 'on')
  })
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals() })
  const room = (place = 0, start = true) => {
    const [on, lostSince, goneSince, everReal, ended] = [ref(start), ref<Date | null>(null), ref<number | null>(null), ref(true), ref(false)]
    let alarm!: ReturnType<typeof useRoomAlarm>
    const wrapper = mount(defineComponent({ setup() { alarm = useRoomAlarm({ on, lostSince, goneSince, everReal, ended, place }); return () => null } }))
    return { on, lostSince, goneSince, everReal, ended, alarm, wrapper }
  }
  const context = () => web.Context.all.at(-1)!

  it('does nothing at all until it is on', async () => {
    const { goneSince } = room(0, false)
    goneSince.value = Date.now()
    await vi.advanceTimersByTimeAsync(RING_AFTER_MS * 2)
    expect(web.Context.all).toHaveLength(0)
  })

  it('rings 2 minutes after the loss, not after it was told, until there is sound', async () => {
    const { goneSince } = room()
    await vi.advanceTimersByTimeAsync(40_000)
    // Told 30 s late.
    goneSince.value = Date.now() - 30_000
    await vi.advanceTimersByTimeAsync(RING_AFTER_MS - 32_000)
    expect(context().started).toBe(0)
    await vi.advanceTimersByTimeAsync(3_000)
    expect(context()).toMatchObject({ ringing: 1, started: 1 })
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    expect(context()).toMatchObject({ ringing: 1, started: 1 })
    goneSince.value = null
    await vi.advanceTimersByTimeAsync(1_000)
    expect(context().ringing).toBe(0)
  })

  it('stays stopped through moments of sound, and rings again for the next loss', async () => {
    const { goneSince, alarm } = room()
    const loss = goneSince.value = Date.now()
    await vi.advanceTimersByTimeAsync(RING_AFTER_MS + 2_000)
    expect(context().ringing).toBe(1)
    alarm.stop()
    expect(context().ringing).toBe(0)
    goneSince.value = null
    await vi.advanceTimersByTimeAsync(2_000)
    goneSince.value = loss
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    expect(context()).toMatchObject({ ringing: 0, started: 1 })
    goneSince.value = Date.now()
    await vi.advanceTimersByTimeAsync(RING_AFTER_MS + 2_000)
    expect(context()).toMatchObject({ ringing: 1, started: 2 })
  })

  it('counts a loss from its first moment, also when a tap turns it on later', async () => {
    const { on, goneSince } = room(0, false)
    goneSince.value = Date.now()
    await vi.advanceTimersByTimeAsync(10_000)
    on.value = true
    await vi.advanceTimersByTimeAsync(RING_AFTER_MS - 12_000)
    expect(context().started).toBe(0)
    await vi.advanceTimersByTimeAsync(3_000)
    expect(context().ringing).toBe(1)
  })

  it('rings at once when the 2 minutes are already over, but not for a page that was asleep', async () => {
    const { on, goneSince } = room(0, false)
    goneSince.value = Date.now()
    await vi.advanceTimersByTimeAsync(RING_AFTER_MS * 2)
    on.value = true
    await vi.advanceTimersByTimeAsync(1_000)
    expect(context().ringing).toBe(1)

    const other = room(1, false)
    await vi.advanceTimersByTimeAsync(1_000)
    // The phone was locked for an hour, and is tapped as it wakes: the room gets a moment to be heard.
    vi.setSystemTime(Date.now() + 3_600_000)
    other.goneSince.value = Date.now() - 3_600_000
    await vi.advanceTimersByTimeAsync(1_000)
    const before = context().started
    other.on.value = true
    await vi.advanceTimersByTimeAsync(GRACE_MS - 3_000)
    expect(other.alarm.ringing.value).toBe(false)
    expect(context().started).toBe(before)
    await vi.advanceTimersByTimeAsync(4_000)
    expect(other.alarm.ringing.value).toBe(true)
  })

  it.each([['before the first tap on LiveKit', false], ['on the home Wi-Fi, where it only waits for the tap', true]])('gives a room that was lost for minutes 8 seconds after a sleep, %s', async (_, start) => {
    web.Context.allowed = false
    const { on, goneSince, alarm } = room(0, start)
    goneSince.value = Date.now()
    await vi.advanceTimersByTimeAsync(RING_AFTER_MS + 30_000)
    vi.setSystemTime(Date.now() + 3_600_000)
    // The tap may even come before the first look.
    web.Context.allowed = true
    on.value = true
    document.body.click()
    for (let ms = 0; ms < GRACE_MS - 1_000; ms += 500) {
      await vi.advanceTimersByTimeAsync(500)
      expect(alarm.ringing.value).toBe(false)
      expect(context().started).toBe(0)
    }
    await vi.advanceTimersByTimeAsync(3_000)
    expect(context().ringing).toBe(1)
  })

  it('goes on ringing after a sleep once it has rung', async () => {
    const { goneSince, alarm } = room()
    goneSince.value = Date.now()
    await vi.advanceTimersByTimeAsync(RING_AFTER_MS + 5_000)
    expect(context().ringing).toBe(1)
    vi.setSystemTime(Date.now() + 60_000)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(alarm.ringing.value).toBe(true)
    expect(context()).toMatchObject({ ringing: 1, started: 1 })
  })

  it('says that a tap sounds it only once it is due, and rings with that tap', async () => {
    web.Context.allowed = false
    const { goneSince, alarm } = room()
    goneSince.value = Date.now()
    await vi.advanceTimersByTimeAsync(RING_AFTER_MS - 2_000)
    expect(alarm.waitsForTap.value).toBe(false)
    await vi.advanceTimersByTimeAsync(4_000)
    expect(alarm.waitsForTap.value).toBe(true)
    useLostSoundRing().setRing(false)
    expect(alarm.waitsForTap.value).toBe(false)
    useLostSoundRing().setRing(true)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(alarm.waitsForTap.value).toBe(true)
    goneSince.value = null
    await vi.advanceTimersByTimeAsync(1_000)
    expect(alarm.waitsForTap.value).toBe(false)
    goneSince.value = Date.now() - RING_AFTER_MS
    await vi.advanceTimersByTimeAsync(1_000)
    web.Context.allowed = true
    document.body.click()
    await vi.advanceTimersByTimeAsync(0)
    expect(context().ringing).toBe(1)
    expect(alarm.waitsForTap.value).toBe(false)
  })

  it('never counts from before it was on for a room that was never heard', async () => {
    const { on, goneSince, everReal } = room(0, false)
    everReal.value = false
    goneSince.value = Date.now()
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    on.value = true
    await vi.advanceTimersByTimeAsync(RING_AFTER_MS - 2_000)
    expect(context().started).toBe(0)
    await vi.advanceTimersByTimeAsync(4_000)
    expect(context().ringing).toBe(1)
  })

  it('says beforehand that it is blocked, and any tap unlocks it', async () => {
    web.Context.allowed = false
    const { alarm } = room()
    await vi.advanceTimersByTimeAsync(0)
    expect(alarm.blocked.value).toBe(true)
    web.Context.allowed = true
    document.body.click()
    await vi.advanceTimersByTimeAsync(0)
    expect(alarm.blocked.value).toBe(false)
    context().set('interrupted')
    expect(alarm.blocked.value).toBe(true)
  })

  it('is blocked when the phone calls it running but its clock stands still, and restarts it by itself', async () => {
    const { alarm } = room()
    await vi.advanceTimersByTimeAsync(3_000)
    expect(alarm.blocked.value).toBe(false)
    // Resuming what says it is running does nothing.
    const suspend = vi.spyOn(context(), 'suspend')
    context().frozenAt = context().currentTime
    await vi.waitUntil(async () => { await vi.advanceTimersByTimeAsync(100); return alarm.blocked.value })
    await vi.advanceTimersByTimeAsync(3_000)
    expect(suspend).toHaveBeenCalledTimes(1)
    expect(alarm.blocked.value).toBe(false)
  })

  it('takes the sound back by itself once it rings', async () => {
    const { goneSince, alarm } = room()
    await vi.advanceTimersByTimeAsync(RING_AFTER_MS)
    context().set('interrupted')
    goneSince.value = 0
    await vi.advanceTimersByTimeAsync(2_000)
    expect(context().state).toBe('running')
    expect(alarm.blocked.value).toBe(false)
  })

  it('rings for each room by itself', async () => {
    const [maya, leo] = [room(0), room(1)]
    await vi.advanceTimersByTimeAsync(RING_AFTER_MS)
    maya.goneSince.value = leo.goneSince.value = 0
    await vi.advanceTimersByTimeAsync(1_000)
    expect(context().ringing).toBe(2)
    maya.alarm.stop()
    expect([maya.alarm.ringing.value, leo.alarm.ringing.value]).toEqual([false, true])
    leo.wrapper.unmount()
    expect(context().ringing).toBe(0)
  })

  it('does not start because the family ended the view, but does not stop for it either', async () => {
    const { goneSince, ended, alarm } = room()
    await vi.advanceTimersByTimeAsync(RING_AFTER_MS)
    ended.value = true
    goneSince.value = 0
    await vi.advanceTimersByTimeAsync(30_000)
    expect(alarm.ringing.value).toBe(false)
    ended.value = false
    await vi.advanceTimersByTimeAsync(1_000)
    ended.value = true
    await vi.advanceTimersByTimeAsync(30_000)
    expect(alarm.ringing.value).toBe(true)
  })
})

const CREDENTIAL = 'riselight_riselight-monitor-credential-v1'
describe('where no alarm may ring', () => {
  let held: { name: string }[] = []
  const device = () => {
    vi.stubGlobal('navigator', { userAgent: '', maxTouchPoints: 5, onLine: true, audioSession: { type: 'auto' }, locks: {
      query: async () => ({ held }),
      request: async (name: string, _options: unknown, run: () => Promise<void>) => {
        const lock = { name }
        held.push(lock)
        await run()
        held = held.filter(other => other !== lock)
      }
    } })
  }
  const setUpAs = (role: string) => localStorage.setItem(CREDENTIAL, JSON.stringify({
    deviceId: 'd', secret: 's', role, monitorId: 'm', householdId: 'h', displayName: 'Device'
  }))
  // Storage is loaded on first use, which doesn't go by the stopped clock.
  beforeAll(() => useLostSoundRing().recheck())
  beforeEach(() => {
    vi.useFakeTimers()
    vi.stubGlobal('AudioContext', web.Context)
    web.Context.all = []
    web.Context.allowed = true
    localStorage.clear()
    held = []
    device()
    setUpAs('viewer')
    localStorage.setItem(LOST_SOUND_RING_KEY, 'on')
  })
  afterEach(async () => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    localStorage.clear()
    // One answer for the whole page, so it has to be taken back between tests.
    await useLostSoundRing().recheck()
  })
  const lose = async () => {
    const goneSince = ref<number | null>(null)
    let alarm!: ReturnType<typeof useRoomAlarm>
    mount(defineComponent({ setup() { alarm = useRoomAlarm({ on: ref(true), lostSince: ref(null), goneSince, everReal: ref(true), ended: ref(false), place: 0 }); return () => null } }))
    await vi.advanceTimersByTimeAsync(RING_AFTER_MS)
    goneSince.value = 0
    return { goneSince, alarm }
  }
  const started = () => web.Context.all.reduce((sum, context) => sum + context.started, 0)
  const ringing = () => web.Context.all.reduce((sum, context) => sum + context.ringing, 0)

  it('stays silent until someone turns the ring on here, and again once it is off', async () => {
    localStorage.setItem(LOST_SOUND_RING_KEY, 'off')
    const { alarm } = await lose()
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    expect(started()).toBe(0)
    expect([alarm.quiet.value, alarm.blocked.value, alarm.unable.value]).toEqual(['off', false, false])
    // As another tab does.
    localStorage.setItem(LOST_SOUND_RING_KEY, 'on')
    await vi.advanceTimersByTimeAsync(2_000)
    expect(ringing()).toBe(1)
    useLostSoundRing().setRing(false)
    expect(ringing()).toBe(0)
  })

  it('keeps ringing when storage fails, or is emptied, in the middle of the night', async () => {
    await lose()
    await vi.advanceTimersByTimeAsync(3_000)
    expect(ringing()).toBe(1)
    const working = localStorage
    vi.stubGlobal('localStorage', { getItem: () => { throw new Error('no') } })
    await vi.advanceTimersByTimeAsync(10_000)
    expect(ringing()).toBe(1)
    vi.stubGlobal('localStorage', working)
    localStorage.removeItem(LOST_SOUND_RING_KEY)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(ringing()).toBe(1)
  })

  it('rings although the choice could not be stored, and says that it holds only for now', async () => {
    localStorage.setItem(LOST_SOUND_RING_KEY, 'off')
    const { alarm } = await lose()
    const working = localStorage
    vi.stubGlobal('localStorage', { getItem: (key: string) => working.getItem(key), setItem: () => { throw new Error('full') } })
    const here = useLostSoundRing()
    here.setRing(true)
    expect(here.kept.value).toBe(false)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(alarm.quiet.value).toBeNull()
    expect(ringing()).toBe(1)
  })

  it('plays the beeps once when it is turned on, and never when another tab is a nursery', async () => {
    localStorage.setItem(LOST_SOUND_RING_KEY, 'off')
    const here = useLostSoundRing()
    here.setRing(true)
    await vi.advanceTimersByTimeAsync(100)
    expect([here.sample.value, started(), ringing()]).toEqual(['played', 1, 1])
    await vi.advanceTimersByTimeAsync(3_000)
    expect([started(), ringing()]).toEqual([1, 0])
    here.setRing(false)
    web.Context.allowed = false
    here.setRing(true)
    await vi.advanceTimersByTimeAsync(3_000)
    expect([here.sample.value, started()]).toEqual(['blocked', 1])
    web.Context.allowed = true
    here.setRing(false)
    const release = holdNursery()
    here.setRing(true)
    await vi.advanceTimersByTimeAsync(3_000)
    expect([here.sample.value, started()]).toEqual([null, 1])
    release()
  })

  it('stops within moments, and stays silent, when another tab makes the device a nursery', async () => {
    await lose()
    await vi.advanceTimersByTimeAsync(3_000)
    expect(ringing()).toBe(1)
    setUpAs('monitor')
    await vi.advanceTimersByTimeAsync(1_500)
    expect(ringing()).toBe(0)
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    expect(started()).toBe(1)
  })

  it('never rings on a nursery, not even where the ring was turned on', async () => {
    setUpAs('monitor')
    const { alarm } = await lose()
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    expect(started()).toBe(0)
    expect(alarm.quiet.value).toBe('nursery')
  })

  it('stays silent while a nursery page is open in any tab, and rings again after it', async () => {
    const release = holdNursery()
    await lose()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(started()).toBe(0)
    release()
    await vi.advanceTimersByTimeAsync(3_000)
    expect(ringing()).toBe(1)
  })

  it.each([['fails', () => Promise.reject(new Error('no'))], ['never answers', () => new Promise(() => undefined)]])('still rings on a phone where asking about other tabs %s', async (_, query) => {
    ;(navigator.locks as unknown as { query: unknown }).query = query
    await lose()
    await vi.advanceTimersByTimeAsync(5_000)
    expect(ringing()).toBe(1)
  })
})

it('has the same beeps as a sound file, for a player that isn’t Web Audio', async () => {
  const file = new DataView(await alarmFile(0).arrayBuffer())
  const text = (at: number) => String.fromCharCode(...[0, 1, 2, 3].map(i => file.getUint8(at + i)))
  expect([text(0), text(8), text(12), text(36)]).toEqual(['RIFF', 'WAVE', 'fmt ', 'data'])
  const wave = alarmWave(file.getUint32(24, true), 880)
  expect(file.getUint32(40, true)).toBe(wave.length * 2)
  expect(file.byteLength).toBe(44 + wave.length * 2)
  const samples = Array.from(wave, (_, i) => file.getInt16(44 + i * 2, true) / 32767)
  expect(Math.max(...samples)).toBeGreaterThan(0.5)
  expect(samples[1_000]).toBeCloseTo(wave[1_000]!, 3)
})
