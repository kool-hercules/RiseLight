// @vitest-environment happy-dom
import { mount } from '@vue/test-utils'
import { afterEach, describe, expect, it } from 'vitest'
import { defineComponent, nextTick } from 'vue'
import { notchSide, useNotchSide } from '../composables/useNotchSide'

describe('the side of the notch', () => {
  afterEach(() => { Reflect.deleteProperty(window, 'orientation') })

  it('follows from the way the phone is turned', () => {
    expect([90, -90, 270].map(notchSide)).toEqual(['left', 'right', 'right'])
    // Upright, upside down, and browsers that don't say: both margins stay.
    expect([0, 180, undefined].map(notchSide)).toEqual([null, null, null])
  })

  it('changes with the phone', async () => {
    const turn = (orientation: number): void => { Object.defineProperty(window, 'orientation', { configurable: true, value: orientation }) }
    turn(90)
    const page = mount(defineComponent({ setup: () => ({ side: useNotchSide() }), template: '<p>{{ side }}</p>' }))
    await nextTick()
    expect(page.text()).toBe('left')
    turn(-90)
    window.dispatchEvent(new Event('orientationchange'))
    await nextTick()
    expect(page.text()).toBe('right')
    page.unmount()
  })
})
