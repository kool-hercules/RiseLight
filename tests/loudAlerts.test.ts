// @vitest-environment happy-dom
import { enableAutoUnmount, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// "Tell me when a room gets loud", and the hidden test behind it. The app keeps
// the choice, listens and notifies.

const app = vi.hoisted(() => ({
  told: [] as unknown[], looked: 0, slow: 0, refuses: false, asked: 0, started: 0, plays: true, result: {} as Record<string, unknown>
}))
vi.mock('../utils/nativeMonitorAudio', async original => ({
  ...await original<typeof import('../utils/nativeMonitorAudio')>(),
  usesNativeMonitorAudio: () => true,
  MonitorAudio: {
    setLostSoundRing: async () => undefined,
    getStatus: async () => ({ lostSoundRing: false }),
    allowNotifications: async () => { app.asked++ },
    playRingSample: async () => ({ played: true }),
    setLoudAlerts: async (options: unknown) => { app.told.push(options); if (app.refuses) throw new Error('no') },
    startDetectorTest: async () => {
      app.started++
      if (app.plays) app.result = Object.fromEntries(['open', 'background', 'locked'].map(phone => [phone, { seconds: 7, answers: 4, cries: 1, failures: 0 }]))
      return { started: app.plays }
    },
    detectorTestResult: async () => { app.looked++; if (app.slow) await new Promise(resolve => setTimeout(resolve, app.slow)); return app.result }
  }
}))

enableAutoUnmount(afterEach)
beforeEach(() => {
  vi.resetModules()
  localStorage.clear()
  localStorage.setItem('riselight-lost-sound-ring-v1', 'off')
  Object.assign(app, { looked: 0, slow: 0, told: [], refuses: false, asked: 0, started: 0, plays: true, result: {} })
})
afterEach(() => { vi.useRealTimers() })

const alerts = async () => (await import('../composables/useLoudAlerts')).useLoudAlerts()
const open = async (loudAlerts: boolean | undefined, props = {}, silentNotifications = false) => {
  ;(await alerts()).note({ loudAlerts, silentNotifications })
  const view = mount((await import('../components/monitor/LostSoundRing.vue')).default, { props: { inApp: true, notifications: 'allowed', backgroundSound: true, ...props } })
  await view.get('[data-testid=ring-line]').trigger('click')
  return view
}
const SWITCH = '[data-testid=loud-switch]'

describe('the switch for a loud room', () => {
  it('is not there in a build that can’t, whose sheet stays as it was', async () => {
    const view = await open(undefined)
    expect(view.find(SWITCH).exists()).toBe(false)
    expect(view.get('h2').text()).toBe('If the sound is lost')
    expect(view.text()).not.toContain('loud')
  })

  it('is off until it is turned on, says what it can’t do, and leaves the ring alone', async () => {
    const view = await open(false)
    expect(view.get('h2').text()).toBe('Alerts on this phone')
    expect(view.get(SWITCH).attributes('aria-checked')).toBe('false')
    expect(view.text()).toContain('This is a help, not a safety device. It can miss crying, and music can count as crying.')
    await view.get(SWITCH).trigger('click')
    expect(app.told).toEqual([{ enabled: true }])
    expect(view.get(SWITCH).attributes('aria-checked')).toBe('true')
    expect(view.get('[data-testid=ring-switch]').attributes('aria-checked')).toBe('false')
    expect(view.find('[data-testid=loud-unheard]').exists()).toBe(false)
  })

  it('says its limits, and on an iPad that it makes no sound', async () => {
    const phone = await open(true)
    expect(phone.text()).toContain('You’re told once more, then at most every half hour for crying. Other noise is told again only after 5 calm minutes.')
    expect(phone.text()).toContain('Sleep or another Focus can hide it.')
    expect(phone.text()).not.toContain('iPad')
    phone.unmount()
    const iPad = await open(true, { notifications: 'off' }, true)
    expect(iPad.text()).toContain('On an iPad it makes no sound, and Sleep or another Focus can hide it.')
    expect(iPad.get('h2').text()).toBe('Alerts on this iPad')
    expect(iPad.text()).toContain('hidden on this iPad')
    expect(iPad.text()).not.toContain('this phone')
  })

  it('goes by the app, and goes back when the app refuses', async () => {
    const view = await open(true)
    expect(view.get(SWITCH).attributes('aria-checked')).toBe('true')
    app.refuses = true
    await view.get(SWITCH).trigger('click')
    await vi.waitFor(() => expect(view.get(SWITCH).attributes('aria-checked')).toBe('true'))
    expect(app.told).toEqual([{ enabled: false }])
  })

  it('is not undone by a report from before the tap', async () => {
    const { on, note, set } = await alerts()
    note({ loudAlerts: false })
    const sent = set(true)
    note({ loudAlerts: false })
    expect(on.value).toBe(true)
    await sent
    note({ loudAlerts: false })
    expect(on.value).toBe(false)
  })

  it.each([
    ['off', true, 'Notifications are off', true],
    ['unanswered', true, 'aren’t allowed on this phone yet', true],
    ['allowed', false, 'Background sound is off', false],
    ['waiting', false, 'Background sound is off', false],
    ['waiting', true, 'hasn’t said yet whether notifications are allowed, so this may not reach you', false]
  ])('says so when nothing would reach the parent (notifications %s, background sound %s)', async (notifications, backgroundSound, words, offers) => {
    if (notifications === 'waiting') vi.useFakeTimers()
    const view = await open(true, { notifications, backgroundSound })
    if (notifications === 'waiting') await vi.advanceTimersByTimeAsync(10_000)
    const said = view.get('[data-testid=loud-unheard]')
    expect(said.text()).toContain(words)
    expect(said.find('button').exists()).toBe(offers)
    if (offers) {
      await said.get('button').trigger('click')
      expect(app.asked).toBe(1)
    }
    await view.get(SWITCH).trigger('click')
    expect(view.find('[data-testid=loud-unheard]').exists()).toBe(false)
  })
})

it('gives iOS ten seconds to answer about notifications before it says so', async () => {
  vi.useFakeTimers()
  const view = await open(true, { notifications: 'waiting' })
  await vi.advanceTimersByTimeAsync(9_900)
  expect(view.find('[data-testid=loud-unheard]').exists()).toBe(false)
  await vi.advanceTimersByTimeAsync(200)
  expect(view.get('[data-testid=loud-unheard]').text()).toContain('hasn’t said yet')
})

describe('the hidden test of Apple’s detector', () => {
  const RESULT = '[data-testid=detector-test]'
  const held = async (view: Awaited<ReturnType<typeof open>>, ms: number) => {
    const words = view.get('.detector-test')
    await words.trigger('pointerdown')
    await vi.advanceTimersByTimeAsync(ms)
    await words.trigger('pointerup')
    await vi.advanceTimersByTimeAsync(0)
  }

  it('comes only after five seconds, and shows a finished test instead of starting over', async () => {
    const view = await open(false)
    vi.useFakeTimers()
    await held(view, 4_900)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(app.started).toBe(0)
    expect(view.find(RESULT).exists()).toBe(false)
    await held(view, 5_000)
    expect(app.started).toBe(1)
    expect(view.get(RESULT).text()).toContain('Locked: 7 s of sound, 4 answers, 1 cries, 0 failures')
    view.unmount()
    const again = await open(false)
    await held(again, 5_000)
    expect(app.started).toBe(1)
    expect(again.get(RESULT).text()).toContain('Locked: 7 s')
    await again.get(`${RESULT} button`).trigger('click')
    expect(app.started).toBe(2)
  })

  it('stops asking once the sheet is closed, also while an answer is on its way', async () => {
    for (const slow of [0, 1_000]) {
      app.slow = slow
      const view = await open(false)
      vi.useFakeTimers()
      await held(view, 5_000)
      view.unmount()
      await vi.advanceTimersByTimeAsync(2_000)
      const before = app.looked
      await vi.advanceTimersByTimeAsync(60_000)
      expect(app.looked).toBe(before)
      vi.useRealTimers()
    }
  })

  it('says when no room plays', async () => {
    app.plays = false
    const view = await open(false)
    vi.useFakeTimers()
    await held(view, 5_000)
    expect(view.get(RESULT).text()).toContain('no room is playing')
  })
})
