// @vitest-environment happy-dom
import { enableAutoUnmount, mount } from '@vue/test-utils'
import { defineComponent, ref } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useRoomAlarm } from '../composables/useRoomAlarm'
import { alarmWave, createAlarmRule, GRACE_MS } from '../utils/roomAlarm'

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
  it('stays stopped until sound has been back and is lost again', () => {
    const rule = createAlarmRule(0)
    run(rule, 1_000, 2_000, true)
    rule.stop()
    expect(run(rule, 3_000, 600_000, true)).toBe(false)
    run(rule, 601_000, 602_000, false)
    expect(rule.look(true, 603_000)).toBe(true)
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

it('is a loud sound that never clips, and starts and ends without a click', () => {
  for (const pitch of [880, 1175]) {
    const wave = alarmWave(48_000, pitch)
    const loudest = wave.reduce((most, sample) => Math.max(most, Math.abs(sample)), 0)
    expect(loudest).toBeGreaterThan(0.5)
    expect(loudest).toBeLessThanOrEqual(1)
    expect([wave[0], wave.at(-1)]).toEqual([0, 0])
  }
})

describe("a room's alarm on the page", () => {
  enableAutoUnmount(afterEach)
  beforeEach(() => {
    vi.useFakeTimers()
    vi.stubGlobal('AudioContext', web.Context)
    web.Context.all = []
    web.Context.allowed = true
  })
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals() })
  const room = (place = 0, start = true) => {
    const [on, lostSince, ended] = [ref(start), ref<Date | null>(null), ref(false)]
    let alarm!: ReturnType<typeof useRoomAlarm>
    const wrapper = mount(defineComponent({ setup() { alarm = useRoomAlarm({ on, lostSince, ended, place }); return () => null } }))
    return { on, lostSince, ended, alarm, wrapper }
  }
  const context = () => web.Context.all.at(-1)!

  it('does nothing at all until it is on', async () => {
    const { lostSince } = room(0, false)
    lostSince.value = new Date()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(web.Context.all).toHaveLength(0)
  })

  it('rings when the room is lost, and stops with real sound or the parent only', async () => {
    const { lostSince, alarm } = room()
    await vi.advanceTimersByTimeAsync(2_000)
    lostSince.value = new Date()
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    expect(context()).toMatchObject({ ringing: 1, started: 1 })
    lostSince.value = null
    await vi.advanceTimersByTimeAsync(1_000)
    expect(context().ringing).toBe(0)
    lostSince.value = new Date()
    await vi.advanceTimersByTimeAsync(1_000)
    expect(context().ringing).toBe(1)
    alarm.stop()
    expect(context().ringing).toBe(0)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(context().ringing).toBe(0)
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

  it('is blocked when the phone calls it running but its clock stands still, until a tap restarts it', async () => {
    const { alarm } = room()
    await vi.advanceTimersByTimeAsync(3_000)
    expect(alarm.blocked.value).toBe(false)
    context().frozenAt = context().currentTime
    await vi.advanceTimersByTimeAsync(3_000)
    expect(alarm.blocked.value).toBe(true)
    // Resuming what says it is running does nothing.
    const suspend = vi.spyOn(context(), 'suspend')
    alarm.unlock()
    await vi.advanceTimersByTimeAsync(2_000)
    expect(suspend).toHaveBeenCalledTimes(1)
    expect(alarm.blocked.value).toBe(false)
  })

  it('takes the sound back by itself once it rings', async () => {
    const { lostSince, alarm } = room()
    await vi.advanceTimersByTimeAsync(1_000)
    context().set('interrupted')
    lostSince.value = new Date()
    await vi.advanceTimersByTimeAsync(2_000)
    expect(context().state).toBe('running')
    expect(alarm.blocked.value).toBe(false)
  })

  it('rings for each room by itself', async () => {
    const [maya, leo] = [room(0), room(1)]
    await vi.advanceTimersByTimeAsync(1_000)
    maya.lostSince.value = leo.lostSince.value = new Date()
    await vi.advanceTimersByTimeAsync(1_000)
    expect(context().ringing).toBe(2)
    maya.alarm.stop()
    expect([maya.alarm.ringing.value, leo.alarm.ringing.value]).toEqual([false, true])
    leo.wrapper.unmount()
    expect(context().ringing).toBe(0)
  })

  it('does not start because the family ended the view, but does not stop for it either', async () => {
    const { lostSince, ended, alarm } = room()
    await vi.advanceTimersByTimeAsync(1_000)
    ended.value = true
    lostSince.value = new Date()
    await vi.advanceTimersByTimeAsync(30_000)
    expect(alarm.ringing.value).toBe(false)
    ended.value = false
    await vi.advanceTimersByTimeAsync(1_000)
    ended.value = true
    await vi.advanceTimersByTimeAsync(30_000)
    expect(alarm.ringing.value).toBe(true)
  })
})
