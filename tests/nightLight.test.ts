// @vitest-environment happy-dom
import { computed, defineComponent, ref } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { enableAutoUnmount, mount } from '@vue/test-utils'
import NightLight from '../components/NightLight.vue'
import { useParentLayer } from '../composables/useParentLayer'
import { createNightLightRuntime } from '../composables/useNightLight'
import { OVERRIDE_STORAGE_KEY } from '../utils/override'
import { createDefaultSchedule, createDefaultSettings } from '../utils/settings'
import { MemoryStorage } from './helpers/memoryStorage'

class FakeClock {
  private currentTime: number
  private nextIntervalId = 1
  private readonly intervals = new Map<number, () => void>()
  setIntervalCalls = 0
  clearIntervalCalls = 0

  constructor(initialTime: Date) {
    this.currentTime = initialTime.getTime()
  }

  now = (): Date => new Date(this.currentTime)

  setInterval = (callback: () => void): number => {
    this.setIntervalCalls += 1
    const intervalId = this.nextIntervalId++
    this.intervals.set(intervalId, callback)
    return intervalId
  }

  clearInterval = (handle: unknown): void => {
    this.clearIntervalCalls += 1
    this.intervals.delete(handle as number)
  }

  advanceOneSecond(): void {
    this.currentTime += 1000
    for (const callback of this.intervals.values()) {
      callback()
    }
  }

  set(time: Date): void {
    this.currentTime = time.getTime()
  }
}

// 2026-10-16 is a Friday. Defaults: story time 19:10, bedtime 19:30, wake
// 06:30, okay 07:00, idle 08:00.
const localDate = (day: number, hours: number, minutes = 0): Date => new Date(2026, 9, day, hours, minutes)

const createRuntime = (initialTime = localDate(16, 12), storage = new MemoryStorage()) => {
  const settings = ref(createDefaultSettings())
  const clock = new FakeClock(initialTime)
  const runtime = createNightLightRuntime(settings, {
    now: clock.now,
    setInterval: clock.setInterval,
    clearInterval: clock.clearInterval,
    storage
  })

  const goTo = (time: Date): void => {
    clock.set(time)
    runtime.refresh()
  }

  return { clock, runtime, settings, storage, goTo }
}

describe('night-light clock lifecycle', () => {
  it('updates the clock and cleans up its interval', () => {
    const { clock, runtime } = createRuntime()

    runtime.startClock()
    const initialTime = runtime.currentTime.value.getTime()
    clock.advanceOneSecond()
    expect(runtime.currentTime.value.getTime()).toBe(initialTime + 1000)

    runtime.dispose()
    expect(clock.clearIntervalCalls).toBe(1)
  })

  it('never creates duplicate intervals when started repeatedly', () => {
    const { clock, runtime } = createRuntime()
    runtime.startClock()
    runtime.startClock()
    expect(clock.setIntervalCalls).toBe(1)
    runtime.dispose()
  })

  it('keeps ticking while the light is off', () => {
    const { clock, runtime } = createRuntime(localDate(16, 12))
    runtime.startClock()
    expect(runtime.isLit.value).toBe(false)
    const start = runtime.currentTime.value.getTime()
    for (let second = 0; second < 90; second += 1) {
      clock.advanceOneSecond()
    }
    expect(runtime.currentTime.value.getTime()).toBe(start + 90_000)
    expect(runtime.isLit.value).toBe(false)
    runtime.dispose()
  })

  it('keeps ticking after Off for now', () => {
    const { clock, runtime, goTo } = createRuntime(localDate(16, 23))
    runtime.startClock()
    runtime.turnOffForNow()
    expect(runtime.isLit.value).toBe(false)
    const start = runtime.currentTime.value.getTime()
    clock.advanceOneSecond()
    expect(runtime.currentTime.value.getTime()).toBe(start + 1000)
    goTo(localDate(17, 6, 45))
    expect(runtime.currentState.value).toBe('wake')
    runtime.dispose()
  })

  it('stop/start cycles and repeated disposal never stack intervals', () => {
    const { clock, runtime } = createRuntime()
    runtime.startClock()
    runtime.stopClock()
    runtime.stopClock()
    runtime.startClock()
    runtime.startClock()
    runtime.dispose()
    runtime.dispose()
    expect(clock.setIntervalCalls).toBe(2)
    expect(clock.clearIntervalCalls).toBe(2)
  })
})

describe('the routine runs by itself', () => {
  it('walks story time → night → wake → awake → idle with no taps', () => {
    const { runtime, goTo } = createRuntime(localDate(16, 19, 5))
    expect(runtime.currentState.value).toBe('inactive')
    expect(runtime.isLit.value).toBe(false)
    expect(runtime.isArmed.value).toBe(true)

    goTo(localDate(16, 19, 15))
    expect(runtime.currentState.value).toBe('bedtime')
    goTo(localDate(16, 23))
    expect(runtime.currentState.value).toBe('night')
    expect(runtime.isLit.value).toBe(true)
    goTo(localDate(17, 6, 45))
    expect(runtime.currentState.value).toBe('wake')
    expect(runtime.humanTimeRemaining.value).toBe('in about 15 minutes')
    goTo(localDate(17, 7, 30))
    expect(runtime.currentState.value).toBe('awake')
    goTo(localDate(17, 8))
    expect(runtime.currentState.value).toBe('inactive')
    runtime.dispose()
  })

  it('applies schedule edits immediately', () => {
    const { runtime, settings } = createRuntime(localDate(17, 6, 40))
    expect(runtime.currentState.value).toBe('wake')
    settings.value.schedule = createDefaultSchedule('07:30')
    expect(runtime.currentState.value).toBe('night')
    runtime.dispose()
  })

  it('recalculates an active wake window when its length changes mid-session', () => {
    const { runtime, settings, goTo } = createRuntime(localDate(16, 23))
    goTo(localDate(17, 6, 40))
    expect(runtime.currentState.value).toBe('wake')
    const before = runtime.progress.value

    // A 10-minute window now starts at 06:50: 06:40 is back to night.
    settings.value.wakeDuration = 10
    expect(runtime.currentState.value).toBe('night')

    // A 60-minute window started at 06:00: 06:40 is two thirds through.
    settings.value.wakeDuration = 60
    expect(runtime.currentState.value).toBe('wake')
    expect(runtime.progress.value).not.toBe(before)
    runtime.dispose()
  })

  it('moves the green time the moment today’s okay time is edited', () => {
    const { runtime, settings, goTo } = createRuntime(localDate(16, 23))
    goTo(localDate(17, 7, 5))
    expect(runtime.currentState.value).toBe('awake')
    settings.value.schedule = settings.value.schedule.map((day, index) => index === 6 ? { ...day, okayTime: '07:30' } : day)
    expect(runtime.currentState.value).toBe('wake')
    runtime.dispose()
  })

  it('is disarmed and dark with auto-schedule off', () => {
    const { runtime, settings } = createRuntime(localDate(16, 23))
    settings.value.autoSchedule = false
    expect(runtime.currentState.value).toBe('inactive')
    expect(runtime.isArmed.value).toBe(false)
    runtime.dispose()
  })
})

describe('overrides', () => {
  it('Start now lights the night, arms the device, and persists', () => {
    const { runtime, settings, storage } = createRuntime(localDate(16, 12))
    settings.value.autoSchedule = false

    runtime.startNow()
    expect(runtime.currentState.value).toBe('night')
    expect(runtime.isArmed.value).toBe(true)
    expect(JSON.parse(storage.getItem(OVERRIDE_STORAGE_KEY)!).override.kind).toBe('on')
    runtime.dispose()
  })

  it('Off for now during an on override with an idle base just cancels it', () => {
    const { runtime, settings, storage } = createRuntime(localDate(16, 12))
    settings.value.autoSchedule = false
    runtime.startNow()
    runtime.turnOffForNow()
    expect(runtime.currentState.value).toBe('inactive')
    expect(runtime.override.value).toBeNull()
    expect(storage.getItem(OVERRIDE_STORAGE_KEY)).toBeNull()
    runtime.dispose()
  })

  it('Off for now over a lit schedule goes dark, and the morning still comes', () => {
    const { runtime, goTo } = createRuntime(localDate(16, 19, 15))
    runtime.turnOffForNow()
    expect(runtime.currentState.value).toBe('inactive')
    expect(runtime.isArmed.value).toBe(true)

    goTo(localDate(16, 23))
    expect(runtime.currentState.value).toBe('inactive')
    goTo(localDate(17, 6, 30))
    expect(runtime.currentState.value).toBe('wake')
    // Expired overrides are cleared on the tick.
    expect(runtime.override.value).toBeNull()
    runtime.dispose()
  })

  it('Start now after Off for now undoes the Off: story time comes back, not night', () => {
    const { runtime } = createRuntime(localDate(16, 19, 15))
    runtime.turnOffForNow()
    expect(runtime.currentState.value).toBe('inactive')
    runtime.startNow()
    expect(runtime.currentState.value).toBe('bedtime')
    expect(runtime.override.value).toBeNull()
    runtime.dispose()
  })

  it('Start now after Off for now in the morning resumes the sunrise where it is', () => {
    const { runtime } = createRuntime(localDate(17, 6, 45))
    runtime.turnOffForNow()
    runtime.startNow()
    expect(runtime.currentState.value).toBe('wake')
    expect(runtime.progress.value).toBeCloseTo(0.5)
    runtime.dispose()
  })

  it('Off for now during an early start that overlaps story time is one tap to dark', () => {
    const { runtime, goTo } = createRuntime(localDate(16, 18, 50))
    runtime.startNow()
    goTo(localDate(16, 19, 15))
    expect(runtime.currentState.value).toBe('night')
    runtime.turnOffForNow()
    expect(runtime.currentState.value).toBe('inactive')
    expect(runtime.override.value?.kind).toBe('off')
    runtime.dispose()
  })

  it('a daytime nap ramps to green then hands back to idle', () => {
    const { runtime, goTo } = createRuntime(localDate(16, 13))
    runtime.startNap(30)
    expect(runtime.currentState.value).toBe('night')
    goTo(localDate(16, 13, 27))
    expect(runtime.currentState.value).toBe('wake')
    goTo(localDate(16, 13, 30))
    expect(runtime.currentState.value).toBe('awake')
    goTo(localDate(16, 13, 45))
    expect(runtime.currentState.value).toBe('inactive')
    runtime.dispose()
  })

  it('restores an override from storage on reload', () => {
    const storage = new MemoryStorage()
    const first = createRuntime(localDate(16, 13), storage)
    first.runtime.startNap(60)
    first.runtime.dispose()

    const second = createRuntime(localDate(16, 13, 20), storage)
    second.runtime.restore()
    expect(second.runtime.currentState.value).toBe('night')
    expect(second.runtime.activeOverride.value?.kind).toBe('nap')
    second.runtime.dispose()
  })

  it('a mid-night reload restores from the schedule with no override at all', () => {
    const { runtime } = createRuntime(localDate(17, 2))
    runtime.restore()
    expect(runtime.currentState.value).toBe('night')
    runtime.dispose()
  })
})

describe('display', () => {
  it('ramps through the wake keyframe at the window midpoint', () => {
    const { runtime, settings } = createRuntime(localDate(17, 6, 45))
    expect(runtime.progress.value).toBeCloseTo(0.5, 5)
    expect(runtime.displayColor.value).toBe(settings.value.colors.wake)
    expect(runtime.displayBrightness.value).toBeCloseTo(settings.value.brightness.wake / 100, 5)
    runtime.dispose()
  })

  it('shows story time in the bedtime colour', () => {
    const { runtime, settings } = createRuntime(localDate(16, 19, 15))
    expect(runtime.displayColor.value).toBe(settings.value.colors.bedtime)
    expect(runtime.displayBrightness.value).toBe(settings.value.brightness.bedtime / 100)
    runtime.dispose()
  })

  it('applies colour and brightness edits to the live phase immediately', () => {
    const { runtime, settings } = createRuntime(localDate(16, 23))
    settings.value.colors.night = '#123456'
    settings.value.brightness.night = 0
    expect(runtime.displayColor.value).toBe('#123456')
    expect(runtime.displayBrightness.value).toBe(0)
    runtime.dispose()
  })

  it('is dark while idle', () => {
    const { runtime } = createRuntime(localDate(16, 12))
    expect(runtime.displayBrightness.value).toBe(0)
    runtime.dispose()
  })
})

describe('previews', () => {
  it('shows the previewed mode exactly and tracks live edits', () => {
    const { runtime, settings } = createRuntime(localDate(16, 12))
    runtime.startPreview('bedtime')
    expect(runtime.displayColor.value).toBe(settings.value.colors.bedtime)
    settings.value.brightness.bedtime = 25
    expect(runtime.displayBrightness.value).toBe(0.25)
    runtime.dispose()
  })

  it('pairs brightness with the mode, even when two modes share a colour', () => {
    const { runtime, settings } = createRuntime(localDate(16, 12))
    settings.value.colors.night = '#ff0000'
    settings.value.colors.awake = '#ff0000'
    settings.value.brightness.night = 0
    settings.value.brightness.awake = 80

    runtime.startPreview('night')
    expect(runtime.displayColor.value).toBe('#ff0000')
    expect(runtime.displayBrightness.value).toBe(0)
    runtime.startPreview('awake')
    expect(runtime.displayColor.value).toBe('#ff0000')
    expect(runtime.displayBrightness.value).toBe(0.8)
    runtime.dispose()
  })

  it('exits back to the live phase', () => {
    const { runtime, settings, goTo } = createRuntime(localDate(16, 23))
    runtime.startPreview('awake')
    goTo(localDate(17, 6, 30))
    runtime.stopPreview()
    expect(runtime.currentState.value).toBe('wake')
    expect(runtime.displayColor.value).toBe(settings.value.colors.night)
    runtime.dispose()
  })
})

describe('plan labels', () => {
  it('derives tonight’s okay-to-get-up time from the schedule', () => {
    const { runtime, settings } = createRuntime(localDate(16, 12))
    expect(runtime.okayTimeLabel.value).toMatch(/7:00\s?AM/i)
    settings.value.schedule = createDefaultSchedule('07:15')
    expect(runtime.okayTimeLabel.value).toMatch(/7:15\s?AM/i)
    expect(runtime.plan.value.bedtime.getHours()).toBe(19)
    runtime.dispose()
  })
})

// The kid screen's tap and corner-hold rules, through the real component.
describe('NightLight child lock', () => {
  enableAutoUnmount(afterEach)

  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  const screenProps = (childLock: boolean) => ({
    currentColor: '#ffe6c7',
    brightness: 0.2,
    isLit: true,
    isPreview: false,
    currentTime: new Date(2026, 9, 16, 23),
    childLock,
    announcement: '',
    needsAudioUnlock: false,
    screenMaySleep: false
  })

  const mountScreen = (childLock: boolean) => mount(NightLight, { props: screenProps(childLock), attachTo: document.body })

  const corner = (wrapper: ReturnType<typeof mountScreen>) => wrapper.find('button.hold-target')

  const holdCorner = async (wrapper: ReturnType<typeof mountScreen>, ms = 2_000) => {
    const target = corner(wrapper)
    await target.trigger('pointerdown', { clientX: 10, clientY: 10, pointerId: 1 })
    vi.advanceTimersByTime(ms)
    await target.trigger('pointerup')
    await target.trigger('click')
  }

  it('locked: taps anywhere, including a short tap on the corner, do nothing', async () => {
    const wrapper = mountScreen(true)
    await wrapper.find('.night-light').trigger('click')
    await wrapper.find('.time-display').trigger('click')
    await holdCorner(wrapper, 100)
    expect(wrapper.emitted('reveal')).toBeUndefined()
    expect(wrapper.emitted('lock')).toBeUndefined()
  })

  it('locked: a 2 s corner hold reveals once and never asks to change the lock', async () => {
    const wrapper = mountScreen(true)
    await holdCorner(wrapper)
    expect(wrapper.emitted('reveal')).toHaveLength(1)
    expect(wrapper.emitted('lock')).toBeUndefined()
  })

  it('unlocked: a tap anywhere reveals the controls', async () => {
    const wrapper = mountScreen(false)
    await wrapper.find('.night-light').trigger('click')
    expect(wrapper.emitted('reveal')).toHaveLength(1)
  })

  it('unlocked: a short tap on the corner reveals exactly once', async () => {
    const wrapper = mountScreen(false)
    await holdCorner(wrapper, 100)
    expect(wrapper.emitted('reveal')).toHaveLength(1)
    expect(wrapper.emitted('lock')).toBeUndefined()
  })

  it('unlocked: a completed corner hold asks to lock and does NOT reveal on release', async () => {
    const wrapper = mountScreen(false)
    await holdCorner(wrapper)
    expect(wrapper.emitted('lock')).toHaveLength(1)
    expect(wrapper.emitted('reveal')).toBeUndefined()
  })

  it('unlocked: the keyboard hold locks and does not reveal', async () => {
    const wrapper = mountScreen(false)
    await corner(wrapper).trigger('keydown', { key: 'Enter' })
    vi.advanceTimersByTime(2_000)
    await corner(wrapper).trigger('keyup', { key: 'Enter' })
    expect(wrapper.emitted('lock')).toHaveLength(1)
    expect(wrapper.emitted('reveal')).toBeUndefined()
  })

  it('locked: the keyboard hold reveals and does not change the lock', async () => {
    const wrapper = mountScreen(true)
    await corner(wrapper).trigger('keydown', { key: ' ' })
    vi.advanceTimersByTime(2_000)
    await corner(wrapper).trigger('keyup', { key: ' ' })
    expect(wrapper.emitted('reveal')).toHaveLength(1)
    expect(wrapper.emitted('lock')).toBeUndefined()
  })

  it('the clock is display-only: no button, no pointer events', () => {
    const wrapper = mountScreen(false)
    expect(wrapper.find('.clock-corner button').exists()).toBe(false)
    expect(wrapper.find('.clock-corner .time-display').exists()).toBe(true)
  })

  // The whole visit, wired the way pages/index.vue wires it: the setting is only
  // ever changed by `lock`, so a locked visit leaves it locked.
  it('locked: the hold opens the controls for this visit only; once they hide a tap does nothing', async () => {
    const settings = ref(createDefaultSettings())
    settings.value.childLock = true
    const parentLayer = useParentLayerHarness(settings)
    const wrapper = mount(parentLayer.Harness, { attachTo: document.body })

    await holdCorner(wrapper as never)
    expect(parentLayer.layer.parentVisible.value).toBe(true)
    expect(settings.value.childLock).toBe(true)

    parentLayer.layer.closeParent()
    await wrapper.vm.$nextTick()
    expect(parentLayer.layer.parentVisible.value).toBe(false)
    await wrapper.find('.night-light').trigger('click')
    await holdCorner(wrapper as never, 100)
    expect(parentLayer.layer.parentVisible.value).toBe(false)
    expect(settings.value.childLock).toBe(true)
  })

  it('unlocked: the hold turns the lock on (persisted setting) without opening the controls', async () => {
    const settings = ref(createDefaultSettings())
    expect(settings.value.childLock).toBe(false)
    const parentLayer = useParentLayerHarness(settings)
    const wrapper = mount(parentLayer.Harness, { attachTo: document.body })

    await holdCorner(wrapper as never)
    expect(settings.value.childLock).toBe(true)
    expect(parentLayer.layer.parentVisible.value).toBe(false)
    // Now locked: taps do nothing.
    await wrapper.find('.night-light').trigger('click')
    expect(parentLayer.layer.parentVisible.value).toBe(false)
  })
})

// NightLight + useParentLayer + a settings ref, wired like pages/index.vue.
const useParentLayerHarness = (settings: ReturnType<typeof ref<ReturnType<typeof createDefaultSettings>>>) => {
  const holder = {} as { layer: ReturnType<typeof useParentLayer> }
  const Harness = defineComponent({
    components: { NightLight },
    setup() {
      holder.layer = useParentLayer({
        childLock: computed(() => settings.value!.childLock),
        isSettingsOpen: ref(false),
        toggleSettings: () => undefined,
        stopPreview: () => undefined,
        firstRun: { pinned: ref(false), dismiss: () => undefined },
        toggleLight: () => undefined
      })
      return {
        settings,
        openParent: holder.layer.openParent,
        lockOn: () => { settings.value!.childLock = true },
        props: computed(() => ({
          currentColor: '#ffe6c7',
          brightness: 0.2,
          isLit: true,
          isPreview: false,
          currentTime: new Date(2026, 9, 16, 23),
          childLock: settings.value!.childLock,
          announcement: '',
          needsAudioUnlock: false,
          screenMaySleep: false
        }))
      }
    },
    template: '<NightLight v-bind="props" @reveal="openParent" @lock="lockOn" />'
  })
  return { Harness, get layer() { return holder.layer } }
}
