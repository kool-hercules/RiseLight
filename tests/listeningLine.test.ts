// @vitest-environment happy-dom
import { enableAutoUnmount, mount } from '@vue/test-utils'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { h, nextTick } from 'vue'
import ListeningLine from '../components/monitor/ListeningLine.vue'

// It says Listening and moves only for sound that is really there.

enableAutoUnmount(afterEach)
beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers() })
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms)
const heard = { peak: null as number | null }
const open = (props: object = {}) => mount(ListeningLine, { props: { words: 'Listening', muted: false, level: () => heard.peak, ...props } })
const bars = (line: ReturnType<typeof open>) => line.find('[data-testid=level]').exists() ? line.get('[data-testid=level]').html() : null

it('moves with the sound, and lies flat without', async () => {
  heard.peak = null
  const line = open()
  await pass(1_000)
  const flat = bars(line)
  await pass(1_000)
  expect(bars(line)).toBe(flat)
  heard.peak = 0
  await pass(1_000)
  expect(bars(line)).toBe(flat)
  heard.peak = 0.05
  await pass(1_000)
  expect(bars(line)).not.toBe(flat)
  heard.peak = null
  await pass(1_000)
  expect(bars(line)).toBe(flat)
})

it('is gone when nothing is heard, and says when all is muted', async () => {
  heard.peak = 0.05
  const line = open({ words: null })
  await pass(1_000)
  expect(line.find('[data-testid=listening]').exists()).toBe(false)
  await line.setProps({ muted: true })
  expect(line.text()).toMatch(/muted/i)
  expect(line.text()).not.toMatch(/listening/i)
  expect(bars(line)).toBeNull()
})

it('needs a level in the iPhone app, or one that can’t be read says nothing', async () => {
  heard.peak = null
  const line = open({ needsLevel: true, level: async () => { if (heard.peak === null) throw new Error('an older build'); return heard.peak } })
  await pass(2_000)
  expect(line.find('[data-testid=listening]').exists()).toBe(false)
  heard.peak = 0.05
  await pass(1_000)
  expect(line.find('[data-testid=listening]').exists()).toBe(true)
})

it('rests while the page is hidden, and says nothing in the iPhone app until there is a level again', async () => {
  let page = 'visible'
  const seen = vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => page as DocumentVisibilityState)
  const show = async (state: string) => { page = state; document.dispatchEvent(new Event('visibilitychange')); await nextTick() }
  heard.peak = 0.05
  const level = vi.fn(() => heard.peak)
  const line = open({ needsLevel: true, level })
  await pass(1_000)
  await show('hidden')
  expect(vi.getTimerCount()).toBe(0)
  level.mockClear()
  await pass(60_000)
  expect(level).not.toHaveBeenCalled()
  heard.peak = null
  await show('visible')
  await pass(1_000)
  expect(level).toHaveBeenCalled()
  expect(line.find('[data-testid=listening]').exists()).toBe(false)
  heard.peak = 0.05
  await pass(1_000)
  expect(line.find('[data-testid=listening]').exists()).toBe(true)
  // Gone from the page, it doesn't begin again.
  line.unmount()
  await show('hidden')
  await show('visible')
  expect(vi.getTimerCount()).toBe(0)
  seen.mockRestore()
})

it('draws nothing while the level stays the same', async () => {
  heard.peak = 0.05
  let drawn = 0
  mount({ render: () => h(ListeningLine, { words: 'Listening', muted: false, level: () => heard.peak, onVnodeUpdated: () => { drawn++ } }) })
  await pass(1_000)
  expect(drawn).toBeGreaterThan(0)
  drawn = 0
  await pass(60_000)
  expect(drawn).toBe(0)
  heard.peak = 0.2
  await pass(1_000)
  expect(drawn).toBeGreaterThan(0)
})
