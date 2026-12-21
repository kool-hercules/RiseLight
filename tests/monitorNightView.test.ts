// @vitest-environment happy-dom
import { mount } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ref } from 'vue'

vi.mock('@zxing/browser', () => ({ BrowserQRCodeReader: class {} }))
vi.mock('../composables/useMonitorFamily', () => ({ useMonitorFamily: () => ({}) }))
vi.mock('../composables/useMonitorViewer', () => ({
  useMonitorViewer: () => ({
    credential: ref({ deviceId: 'v', secret: 's', role: 'viewer', monitorId: 'm', householdId: 'h', displayName: 'Parent' }),
    credentialReady: ref(true),
    state: ref('connected'),
    error: ref(null),
    muted: ref(false),
    audioBlocked: ref(false),
    videoAvailable: ref(true),
    nativeAudio: false,
    nativeStatus: ref(null),
    nativeError: ref(null),
    nativeAudioStopped: ref(false),
    accessRemovedMessage: 'removed',
    loadCredential: vi.fn(async () => undefined),
    connect: vi.fn(async () => undefined),
    setVideoElement: vi.fn(),
    setAudioElement: vi.fn(),
    setMuted: vi.fn(),
    enableAudio: vi.fn()
  })
}))

import Monitor from '../pages/monitor.vue'
import { NIGHT_VIEW_FILTER, NIGHT_VIEW_STORAGE_KEY } from '../composables/useNightView'

const mountPage = () => mount(Monitor, { global: { stubs: { NuxtLink: { template: '<a><slot /></a>' } } } })
const toggleOf = (wrapper: ReturnType<typeof mountPage>) =>
  wrapper.findAll('button').find(button => button.text() === 'Night view')!

describe('night view on the parent screen', () => {
  beforeEach(() => localStorage.clear())

  it('is off by default and sits between Mute and Full screen', () => {
    const wrapper = mountPage()
    const labels = wrapper.findAll('footer button').map(button => button.text())
    expect(labels).toEqual(['Mute', 'Night view', 'Full screen'])
    expect(toggleOf(wrapper).attributes('aria-pressed')).toBe('false')
    expect(wrapper.find('video.monitor-video').attributes('style') ?? '').not.toContain('filter')
    wrapper.unmount()
  })

  it('flips aria-pressed and applies or removes the filter', async () => {
    const wrapper = mountPage()
    await toggleOf(wrapper).trigger('click')
    expect(toggleOf(wrapper).attributes('aria-pressed')).toBe('true')
    expect((wrapper.find('video.monitor-video').element as HTMLElement).style.filter).toBe(NIGHT_VIEW_FILTER)
    await toggleOf(wrapper).trigger('click')
    expect(toggleOf(wrapper).attributes('aria-pressed')).toBe('false')
    expect((wrapper.find('video.monitor-video').element as HTMLElement).style.filter).toBe('')
    wrapper.unmount()
  })

  it('persists per device across remounts', async () => {
    const first = mountPage()
    await toggleOf(first).trigger('click')
    expect(localStorage.getItem(NIGHT_VIEW_STORAGE_KEY)).toBe('1')
    first.unmount()

    const second = mountPage()
    expect(toggleOf(second).attributes('aria-pressed')).toBe('true')
    expect((second.find('video.monitor-video').element as HTMLElement).style.filter).toBe(NIGHT_VIEW_FILTER)
    await toggleOf(second).trigger('click')
    second.unmount()

    const third = mountPage()
    expect(toggleOf(third).attributes('aria-pressed')).toBe('false')
    third.unmount()
  })

  it('still works when storage throws (private mode)', async () => {
    const getItem = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('denied') })
    const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('denied') })
    const wrapper = mountPage()
    expect(toggleOf(wrapper).attributes('aria-pressed')).toBe('false')
    await toggleOf(wrapper).trigger('click')
    expect(toggleOf(wrapper).attributes('aria-pressed')).toBe('true')
    wrapper.unmount()
    getItem.mockRestore()
    setItem.mockRestore()
  })
})
