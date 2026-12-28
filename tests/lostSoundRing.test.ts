// @vitest-environment happy-dom
import { enableAutoUnmount, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// The setting itself, each time as a page that was just opened.

const app = vi.hoisted(() => ({ native: false, told: [] as unknown[], old: false, beeps: 0, asked: 0, has: false }))
vi.mock('../utils/nativeMonitorAudio', async original => ({
  ...await original<typeof import('../utils/nativeMonitorAudio')>(),
  usesNativeMonitorAudio: () => app.native,
  MonitorAudio: {
    setLostSoundRing: async (options: unknown) => { if (app.old) throw new Error('not implemented'); app.told.push(options) },
    getStatus: async () => ({ lostSoundRing: app.has }),
    allowNotifications: async () => { app.asked++ },
    playRingSample: async () => { app.beeps++; return { played: true } }
  }
}))
const KEY = 'riselight-lost-sound-ring-v1'
const VIEWER = { deviceId: 'd', secret: 's', role: 'viewer', monitorId: 'm', householdId: 'h', displayName: 'Phone' } as const

enableAutoUnmount(afterEach)
beforeEach(() => {
  vi.resetModules()
  localStorage.clear()
  Object.assign(app, { native: false, told: [], old: false, beeps: 0, asked: 0, has: false })
})
const open = async (inApp = false) => {
  const view = mount((await import('../components/monitor/LostSoundRing.vue')).default, { props: { inApp } })
  await vi.waitFor(async () => expect((await import('../composables/useMonitorCredential')).useMonitorCredential().ready.value).toBe(true))
  if (view.find('[data-testid=ring-line]').exists()) await view.get('[data-testid=ring-line]').trigger('click')
  return view
}
const news = (view: Awaited<ReturnType<typeof open>>) => view.find('[data-testid=ring-news]').exists()

describe('that a lost sound no longer rings by itself', () => {
  it('is told until it was seen, and then never again', async () => {
    const first = await open()
    expect(first.get('[role=switch]').attributes('aria-checked')).toBe('false')
    expect(news(first)).toBe(true)
    await first.get('[data-testid=ring-news]').trigger('click')
    expect(news(first)).toBe(false)
    vi.resetModules()
    expect(news(await open())).toBe(false)
  })
  it('is not told to someone who used the switch, or who only just joined', async () => {
    localStorage.setItem(KEY, 'off')
    expect(news(await open())).toBe(false)
    vi.resetModules()
    localStorage.clear()
    await (await import('../composables/useMonitorCredential')).useMonitorCredential().save(VIEWER)
    expect(news(await open())).toBe(false)
  })
})

it('shows what was chosen each time the page is opened', async () => {
  localStorage.setItem(KEY, 'on')
  expect((await open()).get('[role=switch]').attributes('aria-checked')).toBe('true')
})

describe('in the iPhone app', () => {
  it('says that a Focus can hide the notification, while the ring is off', async () => {
    app.native = true
    const view = await open(true)
    await view.setProps({ notifications: 'allowed' })
    expect(view.text()).toContain('Sleep or another Focus can hide it.')
    await view.get('[role=switch]').trigger('click')
    expect(view.text()).not.toContain('Focus')
    await view.get('[role=switch]').trigger('click')
    expect(view.text()).toContain('Focus')
    await view.setProps({ notifications: 'off' })
    expect(view.text()).toContain('Nothing would alert you')
    expect(view.text()).not.toContain('Focus')
  })
  it.each(['unanswered', 'off'] as const)('says that nothing would alert anyone with notifications %s, and offers both fixes', async notifications => {
    app.native = true
    const view = await open(true)
    const warning = () => view.find('[data-testid=alerts-nobody]')
    expect(warning().exists()).toBe(false)
    await view.setProps({ notifications })
    expect(warning().text()).toContain('Nothing would alert you')
    await warning().get('button').trigger('click')
    expect(app.asked).toBe(1)
    await view.setProps({ notifications: 'allowed' })
    expect(warning().exists()).toBe(false)
    await view.setProps({ notifications })
    await view.get('[role=switch]').trigger('click')
    expect(warning().exists()).toBe(false)
    await view.get('[role=switch]').trigger('click')
    expect(warning().exists()).toBe(true)
  })
  it('says so too while iOS doesn’t answer, after a short wait, until it does', async () => {
    app.native = true
    const view = await open(true)
    const warning = () => view.find('[data-testid=alerts-nobody]')
    vi.useFakeTimers()
    try {
      await view.setProps({ notifications: 'waiting' })
      await vi.advanceTimersByTimeAsync(9_000)
      expect(warning().exists()).toBe(false)
      await vi.advanceTimersByTimeAsync(2_000)
      expect(warning().text()).toContain('iOS hasn’t said yet')
      expect(warning().find('button').exists()).toBe(false)
      expect(app.told.some(told => (told as { enabled: boolean }).enabled)).toBe(false)
      await view.setProps({ notifications: 'allowed' })
      expect(warning().exists()).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })
  it('takes no answer for waiting only from a build that has the setting, and while it listens', async () => {
    const { notificationsHere } = await import('../utils/nativeMonitorAudio')
    const status = { state: 'connected', muted: false, nurseryPresent: true, alerting: false, accessRemoved: false } as const
    expect(notificationsHere(status)).toBeUndefined()
    expect(notificationsHere({ ...status, lostSoundRing: false })).toBe('waiting')
    expect(notificationsHere({ ...status, lostSoundRing: false, notifications: 'off' })).toBe('off')
    expect(notificationsHere({ ...status, lostSoundRing: false, state: 'stopped' })).toBeUndefined()
  })
  it('doesn’t say it on a nursery, which never alerts anyone', async () => {
    app.native = true
    localStorage.setItem('riselight_riselight-monitor-credential-v1', JSON.stringify({ ...VIEWER, role: 'monitor' }))
    const view = await open(true)
    await view.setProps({ notifications: 'off' })
    await vi.waitFor(() => expect(view.text()).toContain('this device is a nursery'))
    expect(view.find('[data-testid=alerts-nobody]').exists()).toBe(false)
  })
  it('hands the choice to the app, which plays the beeps', async () => {
    app.native = true
    const view = await open(true)
    expect(view.text()).not.toContain('can’t notify')
    await view.get('[role=switch]').trigger('click')
    await vi.waitFor(() => expect(app.beeps).toBe(1))
    expect(app.told.at(-1)).toEqual({ enabled: true, nursery: false })
    await vi.waitFor(() => expect(view.text()).toContain('The alarm is just as loud.'))
    expect(view.text()).not.toContain('three beeps')
    await view.get('[role=switch]').trigger('click')
    expect(app.told.at(-1)).toEqual({ enabled: false, nursery: false })
  })
  it('tells it that this device is a nursery', async () => {
    app.native = true
    localStorage.setItem(KEY, 'on')
    localStorage.setItem('riselight_riselight-monitor-credential-v1', JSON.stringify({ ...VIEWER, role: 'monitor' }))
    await (await import('../composables/useLostSoundRing')).useLostSoundRing().recheck()
    await vi.waitFor(() => expect(app.told.at(-1)).toEqual({ enabled: true, nursery: true }))
  })
  it('takes the choice back from the app when iOS cleared the page’s storage', async () => {
    app.native = app.has = true
    const view = await open(true)
    await (await import('../composables/useLostSoundRing')).useLostSoundRing().tellApp()
    expect(app.told).toEqual([{ enabled: true, nursery: false }])
    expect(view.get('[role=switch]').attributes('aria-checked')).toBe('true')
    expect(localStorage.getItem(KEY)).toBe('on')
  })
  it('but not over a choice made here', async () => {
    app.native = app.has = true
    localStorage.setItem(KEY, 'off')
    const view = await open(true)
    await (await import('../composables/useLostSoundRing')).useLostSoundRing().tellApp()
    expect(app.told).toEqual([{ enabled: false, nursery: false }])
    expect(view.get('[role=switch]').attributes('aria-checked')).toBe('false')
  })
  it('says nothing to it while storage gives no answer, and gets past an older build', async () => {
    app.native = true
    const working = localStorage
    vi.stubGlobal('localStorage', { getItem: () => { throw new Error('no') } })
    const { useLostSoundRing } = await import('../composables/useLostSoundRing')
    await useLostSoundRing().tellApp()
    expect(app.told).toEqual([])
    vi.stubGlobal('localStorage', working)
    app.old = true
    await expect(useLostSoundRing().tellApp()).resolves.toBeUndefined()
  })
})
