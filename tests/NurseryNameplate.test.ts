// @vitest-environment happy-dom
import { mount } from '@vue/test-utils'
import { expect, it } from 'vitest'
import NightLight from '../components/NightLight.vue'

const show = (currentTime: Date, isLit: boolean) => mount(NightLight, {
  props: {
    currentColor: '#ff8800' as never, brightness: 0.1, isLit, isPreview: false, currentTime, childLock: false, announcement: '',
    needsAudioUnlock: false, screenMaySleep: false, nurseryName: 'Leo', identifying: true,
    nurseryStatus: { tone: 'ready', title: 'Ready', detail: '' }
  }
})

it('shows "Which iPad is this?" no brighter than the clock', () => {
  for (const lit of [true, false]) {
    const wrapper = show(new Date(2026, 11, 24, 2), lit)
    const clock = (wrapper.find('.clock-corner').element as HTMLElement).style
    const large = (wrapper.find('[data-testid="identify"] > div').element as HTMLElement).style
    expect(large.opacity).toBe(clock.opacity)
    expect(large.color).toBe(clock.color)
  }
})

it('drifts the name that stays on all night, lit or not', () => {
  for (const lit of [true, false]) {
    const places = [0, 10, 20, 30].map(minute =>
      (show(new Date(2026, 11, 24, 2, minute), lit).find('[data-testid="nameplate"]').element as HTMLElement).style.transform)
    expect(new Set(places).size).toBeGreaterThan(1)
  }
})
