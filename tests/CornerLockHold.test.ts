// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { enableAutoUnmount, mount } from '@vue/test-utils'
import CornerLockHold from '../components/CornerLockHold.vue'

const mountHold = (locked = false) => mount(CornerLockHold, {
  props: { locked },
  attachTo: document.body
})

type Wrapper = ReturnType<typeof mountHold>

const down = (wrapper: Wrapper, x = 100, y = 100) =>
  wrapper.trigger('pointerdown', { clientX: x, clientY: y, pointerId: 1 })

// A whole press the way a browser delivers it: down, hold, up, then click.
const press = async (wrapper: Wrapper, ms: number) => {
  await down(wrapper)
  vi.advanceTimersByTime(ms)
  await wrapper.trigger('pointerup')
  await wrapper.trigger('click')
}

const nothingEmitted = (wrapper: Wrapper) => {
  expect(wrapper.emitted('lock')).toBeUndefined()
  expect(wrapper.emitted('reveal')).toBeUndefined()
}

enableAutoUnmount(afterEach)

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
})

// A completed 2 s hold means "open the controls" when locked and "lock" when
// unlocked; the other event must never fire from it.
describe.each([
  ['locked', true, 'reveal', 'lock', 'Hold for 2 seconds to open the parent controls'],
  ['unlocked', false, 'lock', 'reveal', 'Hold for 2 seconds to lock the screen']
])('CornerLockHold (%s)', (_name, locked, holdEvent, otherEvent, label) => {
  it('labels the target for the action it performs', () => {
    expect(mountHold(locked).attributes('aria-label')).toBe(label)
  })

  it(`a 2 s pointer hold emits ${holdEvent} once, and the release adds nothing`, async () => {
    const wrapper = mountHold(locked)
    await down(wrapper)
    vi.advanceTimersByTime(1_999)
    expect(wrapper.emitted(holdEvent)).toBeUndefined()
    vi.advanceTimersByTime(1)
    expect(wrapper.emitted(holdEvent)).toHaveLength(1)
    await wrapper.trigger('pointerup')
    await wrapper.trigger('click')
    expect(wrapper.emitted(holdEvent)).toHaveLength(1)
    expect(wrapper.emitted(otherEvent)).toBeUndefined()
  })

  it('does nothing when released at 1.9 s', async () => {
    const wrapper = mountHold(locked)
    await down(wrapper)
    vi.advanceTimersByTime(1_900)
    await wrapper.trigger('pointerup')
    vi.advanceTimersByTime(5_000)
    expect(wrapper.emitted('lock')).toBeUndefined()
  })

  it('cancels when the pointer moves more than 10 px', async () => {
    const wrapper = mountHold(locked)
    await down(wrapper, 100, 100)
    vi.advanceTimersByTime(1_000)
    await wrapper.trigger('pointermove', { clientX: 100, clientY: 111, pointerId: 1 })
    vi.advanceTimersByTime(5_000)
    nothingEmitted(wrapper)
  })

  it('tolerates a wobble of up to 10 px', async () => {
    const wrapper = mountHold(locked)
    await down(wrapper, 100, 100)
    await wrapper.trigger('pointermove', { clientX: 106, clientY: 108, pointerId: 1 })
    vi.advanceTimersByTime(2_000)
    expect(wrapper.emitted(holdEvent)).toHaveLength(1)
  })

  // One hold per test: a second pointerdown restarts the hold itself, which
  // would hide a cancel that did nothing.
  it.each(['pointercancel', 'lostpointercapture', 'blur'])('cancels on %s', async event => {
    const wrapper = mountHold(locked)
    await down(wrapper)
    await wrapper.trigger(event)
    vi.advanceTimersByTime(5_000)
    nothingEmitted(wrapper)
  })

  it.each([['Enter'], [' ']])(`holding %j for 2 s emits ${holdEvent} and nothing else`, async key => {
    const wrapper = mountHold(locked)
    await wrapper.trigger('keydown', { key })
    vi.advanceTimersByTime(2_000)
    expect(wrapper.emitted(holdEvent)).toHaveLength(1)
    await wrapper.trigger('keyup', { key })
    expect(wrapper.emitted(holdEvent)).toHaveLength(1)
    expect(wrapper.emitted(otherEvent)).toBeUndefined()
  })

  it('does not restart the hold on key repeats', async () => {
    const wrapper = mountHold(locked)
    await wrapper.trigger('keydown', { key: 'Enter' })
    for (let i = 0; i < 3; i++) {
      vi.advanceTimersByTime(500)
      await wrapper.trigger('keydown', { key: 'Enter', repeat: true })
    }
    // 1.5 s in: repeats must not have pushed the deadline out.
    vi.advanceTimersByTime(500)
    expect(wrapper.emitted(holdEvent)).toHaveLength(1)
  })

  it('stops key events from reaching the page shortcuts', async () => {
    const onKeyDown = vi.fn()
    document.addEventListener('keydown', onKeyDown)
    const wrapper = mountHold(locked)
    await wrapper.trigger('keydown', { key: ' ' })
    document.removeEventListener('keydown', onKeyDown)
    expect(onKeyDown).not.toHaveBeenCalled()
  })

  it('does not keep a timer after unmounting mid-hold', async () => {
    const wrapper = mountHold(locked)
    await down(wrapper)
    wrapper.unmount()
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe('CornerLockHold: locked', () => {
  it('a short tap and a short key press do nothing', async () => {
    const wrapper = mountHold(true)
    await press(wrapper, 100)
    await wrapper.trigger('keydown', { key: 'Enter' })
    await wrapper.trigger('keyup', { key: 'Enter' })
    nothingEmitted(wrapper)
  })

  it('an early key release does nothing', async () => {
    const wrapper = mountHold(true)
    await wrapper.trigger('keydown', { key: ' ' })
    vi.advanceTimersByTime(1_000)
    await wrapper.trigger('keyup', { key: ' ' })
    vi.advanceTimersByTime(5_000)
    nothingEmitted(wrapper)
  })

  it('shows no lock icon after the hold (the lock did not change)', async () => {
    const wrapper = mountHold(true)
    await down(wrapper)
    vi.advanceTimersByTime(2_000)
    await wrapper.vm.$nextTick()
    expect(wrapper.find('.hold-icon').exists()).toBe(false)
  })

  it('a tap right after a completed hold still does nothing', async () => {
    const wrapper = mountHold(true)
    await press(wrapper, 2_000)
    await press(wrapper, 100)
    expect(wrapper.emitted('reveal')).toHaveLength(1)
    expect(wrapper.emitted('lock')).toBeUndefined()
  })
})

describe('CornerLockHold: unlocked', () => {
  it('a short tap reveals the controls', async () => {
    const wrapper = mountHold(false)
    await press(wrapper, 100)
    expect(wrapper.emitted('reveal')).toHaveLength(1)
    expect(wrapper.emitted('lock')).toBeUndefined()
  })

  it('a short key press reveals; an early key release after a longer hold does not lock', async () => {
    const wrapper = mountHold(false)
    await wrapper.trigger('keydown', { key: 'Enter' })
    await wrapper.trigger('keyup', { key: 'Enter' })
    expect(wrapper.emitted('reveal')).toHaveLength(1)
    expect(wrapper.emitted('lock')).toBeUndefined()
  })

  it('a tap right after a completed hold reveals (the swallowed click is one-shot)', async () => {
    const wrapper = mountHold(false)
    await press(wrapper, 2_000)
    expect(wrapper.emitted('lock')).toHaveLength(1)
    expect(wrapper.emitted('reveal')).toBeUndefined()
    await press(wrapper, 100)
    expect(wrapper.emitted('reveal')).toHaveLength(1)
  })

  it('shows the ring while holding, then the lock icon for about 1.5 s', async () => {
    const wrapper = mountHold(false)
    await down(wrapper)
    expect(wrapper.find('.hold-ring').exists()).toBe(true)
    vi.advanceTimersByTime(2_000)
    await wrapper.vm.$nextTick()
    expect(wrapper.find('.hold-ring').exists()).toBe(false)
    expect(wrapper.find('.hold-icon').attributes('data-state')).toBe('locked')
    vi.advanceTimersByTime(1_499)
    await wrapper.vm.$nextTick()
    expect(wrapper.find('.hold-icon').exists()).toBe(true)
    vi.advanceTimersByTime(1)
    await wrapper.vm.$nextTick()
    expect(wrapper.find('.hold-icon').exists()).toBe(false)
  })

  it('does not let the click bubble to the night light behind it', async () => {
    const onClick = vi.fn()
    const parent = mount({
      components: { CornerLockHold },
      template: '<div @click="onClick"><CornerLockHold :locked="false" /></div>',
      methods: { onClick }
    }, { attachTo: document.body })
    await parent.find('button').trigger('click')
    expect(onClick).not.toHaveBeenCalled()
    parent.unmount()
  })
})
