// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { enableAutoUnmount, mount } from '@vue/test-utils'
import HoldToToggleLock from '../components/HoldToToggleLock.vue'

const mountHold = (locked = false) => mount(HoldToToggleLock, {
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

enableAutoUnmount(afterEach)

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
})

describe.each([
  ['unlocked', false, 'locked', 'Hold for 2 seconds to lock the screen'],
  ['locked', true, 'unlocked', 'Hold for 2 seconds to unlock the screen']
])('HoldToToggleLock (%s)', (_name, locked, becomes, label) => {
  it('labels the target for the action it performs', () => {
    expect(mountHold(locked).attributes('aria-label')).toBe(label)
  })

  it('toggles after a 2 s pointer hold, and does not reveal on release', async () => {
    const wrapper = mountHold(locked)
    await down(wrapper)
    vi.advanceTimersByTime(1_999)
    expect(wrapper.emitted('toggle')).toBeUndefined()
    vi.advanceTimersByTime(1)
    expect(wrapper.emitted('toggle')).toHaveLength(1)
    await wrapper.trigger('pointerup')
    await wrapper.trigger('click')
    expect(wrapper.emitted('reveal')).toBeUndefined()
    expect(wrapper.emitted('toggle')).toHaveLength(1)
  })

  it('shows the ring while holding and the new state\'s icon for about 1.5 s after', async () => {
    const wrapper = mountHold(locked)
    await down(wrapper)
    expect(wrapper.find('.hold-ring').exists()).toBe(true)
    vi.advanceTimersByTime(2_000)
    await wrapper.vm.$nextTick()
    expect(wrapper.find('.hold-ring').exists()).toBe(false)
    expect(wrapper.find('.hold-icon').attributes('data-state')).toBe(becomes)
    vi.advanceTimersByTime(1_499)
    await wrapper.vm.$nextTick()
    expect(wrapper.find('.hold-icon').exists()).toBe(true)
    vi.advanceTimersByTime(1)
    await wrapper.vm.$nextTick()
    expect(wrapper.find('.hold-icon').exists()).toBe(false)
  })

  it('does nothing when released at 1.9 s', async () => {
    const wrapper = mountHold(locked)
    await down(wrapper)
    vi.advanceTimersByTime(1_900)
    await wrapper.trigger('pointerup')
    vi.advanceTimersByTime(5_000)
    expect(wrapper.emitted('toggle')).toBeUndefined()
  })

  it('cancels when the pointer moves more than 10 px', async () => {
    const wrapper = mountHold(locked)
    await down(wrapper, 100, 100)
    vi.advanceTimersByTime(1_000)
    await wrapper.trigger('pointermove', { clientX: 100, clientY: 111, pointerId: 1 })
    vi.advanceTimersByTime(5_000)
    expect(wrapper.emitted('toggle')).toBeUndefined()
  })

  it('tolerates a wobble of up to 10 px', async () => {
    const wrapper = mountHold(locked)
    await down(wrapper, 100, 100)
    await wrapper.trigger('pointermove', { clientX: 106, clientY: 108, pointerId: 1 })
    vi.advanceTimersByTime(2_000)
    expect(wrapper.emitted('toggle')).toHaveLength(1)
  })

  // One hold per test: a second pointerdown restarts the hold itself, which
  // would hide a cancel that did nothing.
  it.each(['pointercancel', 'lostpointercapture', 'blur'])('cancels on %s', async event => {
    const wrapper = mountHold(locked)
    await down(wrapper)
    await wrapper.trigger(event)
    vi.advanceTimersByTime(5_000)
    expect(wrapper.emitted('toggle')).toBeUndefined()
  })

  it.each([['Enter'], [' ']])('toggles after holding %j for 2 s, and does not reveal', async key => {
    const wrapper = mountHold(locked)
    await wrapper.trigger('keydown', { key })
    vi.advanceTimersByTime(2_000)
    expect(wrapper.emitted('toggle')).toHaveLength(1)
    await wrapper.trigger('keyup', { key })
    expect(wrapper.emitted('reveal')).toBeUndefined()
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
    expect(wrapper.emitted('toggle')).toHaveLength(1)
  })

  it('does not toggle when the key is released early', async () => {
    const wrapper = mountHold(locked)
    await wrapper.trigger('keydown', { key: ' ' })
    vi.advanceTimersByTime(1_000)
    await wrapper.trigger('keyup', { key: ' ' })
    vi.advanceTimersByTime(5_000)
    expect(wrapper.emitted('toggle')).toBeUndefined()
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

  it('a completed hold does not eat the next tap after it', async () => {
    const wrapper = mountHold(locked)
    await press(wrapper, 2_000)
    expect(wrapper.emitted('toggle')).toHaveLength(1)
    // A later short tap behaves like any tap (reveals only when unlocked).
    await press(wrapper, 100)
    expect(wrapper.emitted('reveal')?.length ?? 0).toBe(locked ? 0 : 1)
  })
})

describe('HoldToToggleLock taps', () => {
  it('locked: a short tap does nothing', async () => {
    const wrapper = mountHold(true)
    await press(wrapper, 100)
    expect(wrapper.emitted('reveal')).toBeUndefined()
    expect(wrapper.emitted('toggle')).toBeUndefined()
  })

  it('unlocked: a short tap reveals the controls', async () => {
    const wrapper = mountHold(false)
    await press(wrapper, 100)
    expect(wrapper.emitted('reveal')).toHaveLength(1)
    expect(wrapper.emitted('toggle')).toBeUndefined()
  })

  it('unlocked: a short key press reveals; locked: it does not', async () => {
    const open = mountHold(false)
    await open.trigger('keydown', { key: 'Enter' })
    await open.trigger('keyup', { key: 'Enter' })
    expect(open.emitted('reveal')).toHaveLength(1)

    const locked = mountHold(true)
    await locked.trigger('keydown', { key: 'Enter' })
    await locked.trigger('keyup', { key: 'Enter' })
    expect(locked.emitted('reveal')).toBeUndefined()
  })

  it('does not let the click bubble to the night light behind it', async () => {
    const onClick = vi.fn()
    const parent = mount({
      components: { HoldToToggleLock },
      template: '<div @click="onClick"><HoldToToggleLock :locked="false" /></div>',
      methods: { onClick }
    }, { attachTo: document.body })
    await parent.find('button').trigger('click')
    expect(onClick).not.toHaveBeenCalled()
    parent.unmount()
  })
})
