// @vitest-environment happy-dom
import { mount } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ref } from 'vue'

const viewerMock = vi.hoisted(() => ({ setListenBoost: vi.fn() }))

vi.mock('@zxing/browser', () => ({ BrowserQRCodeReader: class {} }))
vi.mock('../composables/useMonitorFamily', () => ({ useMonitorFamily: () => ({}) }))
vi.mock('../composables/useMonitorViewer', () => ({
  useMonitorViewer: () => ({
    credential: ref({ deviceId: 'v', secret: 's', role: 'viewer', monitorId: 'm', householdId: 'h', displayName: 'Parent' }),
    credentialReady: ref(true),
    nurseryId: ref('m'),
    nurseryName: ref('Nursery'),
    severalNurseries: ref(false),
    nurseryUnavailable: ref(false), nurseryRemoved: ref(false),
    switchNursery: vi.fn(),
    state: ref('connected'),
    error: ref(null),
    muted: ref(false),
    audioBlocked: ref(false), soundHold: ref(null), soundLevel: async () => .01,
    videoAvailable: ref(true), homeStreaming: ref(false), picture: ref('moving'), resumePicture: vi.fn(),
    soundAvailable: ref(true),
    nurseryCapture: ref(null),
    nativeAudio: false,
    nativeStatus: ref(null),
    nativeError: ref(null),
    nativeAudioStopped: ref(false), nativeCantStart: ref(false),
    backgroundSound: ref(true), accessRemovedMessage: 'removed',
    loadCredential: vi.fn(async () => undefined),
    connect: vi.fn(async () => undefined),
    setVideoElement: vi.fn(),
    setAudioElement: vi.fn(),
    setMuted: vi.fn(),
    soundReceived: async () => ({ bytes: performance.now(), peak: 0.1 }),
    enableAudio: vi.fn(),
    listenBoost: ref('louder'),
    setListenBoost: viewerMock.setListenBoost
  })
}))

vi.mock('../utils/monitorApi', async original => ({
  ...await original<typeof import('../utils/monitorApi')>(),
  getNurseries: vi.fn(async () => ({}))
}))

import Monitor from '../pages/monitor.vue'
import {
  applyNightViewCurve,
  NIGHT_VIEW_CURVES,
  NIGHT_VIEW_STORAGE_KEY,
  nightViewFilterId
} from '../composables/useNightView'

const mountPage = () => mount(Monitor, { global: { stubs: { NuxtLink: { template: '<a><slot /></a>' } } } })
const toggleOf = (wrapper: ReturnType<typeof mountPage>) =>
  wrapper.findAll('button').find(button => button.text().startsWith('Night view'))!
const openMore = async () => {
  const wrapper = mountPage()
  await wrapper.get('button[aria-label="More"]').trigger('click')
  return wrapper
}
const videoFilter = (wrapper: ReturnType<typeof mountPage>) =>
  (wrapper.find('video').element as HTMLElement).style.filter

describe('night view on the parent screen', () => {
  beforeEach(() => localStorage.clear())

  it('is off by default', async () => {
    const wrapper = await openMore()
    expect(toggleOf(wrapper).attributes('aria-pressed')).toBe('false')
    expect(wrapper.find('video').attributes('style') ?? '').not.toContain('filter')
    wrapper.unmount()
  })

  it('cycles Off, On, Strong and back, applying the matching SVG filter', async () => {
    const wrapper = await openMore()
    await toggleOf(wrapper).trigger('click')
    expect(toggleOf(wrapper).text()).toBe('Night view On')
    expect(toggleOf(wrapper).attributes('aria-pressed')).toBe('true')
    expect(videoFilter(wrapper)).toContain(`#${nightViewFilterId('on')}`)

    await toggleOf(wrapper).trigger('click')
    expect(toggleOf(wrapper).text()).toBe('Night view Strong')
    expect(videoFilter(wrapper)).toContain(`#${nightViewFilterId('strong')}`)

    await toggleOf(wrapper).trigger('click')
    expect(toggleOf(wrapper).text()).toBe('Night view Off')
    expect(toggleOf(wrapper).attributes('aria-pressed')).toBe('false')
    expect(videoFilter(wrapper)).toBe('')
    wrapper.unmount()
  })

  it('renders each filter from the tuned curve, so the maths and the page agree', async () => {
    const wrapper = await openMore()
    for (const level of ['on', 'strong'] as const) {
      const curve = NIGHT_VIEW_CURVES[level]
      const filter = wrapper.find(`filter#${nightViewFilterId(level)}`)
      expect(filter.exists()).toBe(true)
      expect(filter.attributes('color-interpolation-filters')).toBe('sRGB')
      expect(filter.find('feColorMatrix').attributes('values')).toBe(String(curve.saturation))
      const funcs = filter.findAll('feComponentTransfer')
      for (const func of funcs[0].findAll('*')) {
        expect(func.attributes('type')).toBe('linear')
        expect(func.attributes('slope')).toBe(String(curve.slope))
        expect(func.attributes('intercept')).toBe(String(curve.intercept))
      }
      for (const func of funcs[1].findAll('*')) {
        expect(func.attributes('type')).toBe('gamma')
        expect(func.attributes('exponent')).toBe(String(curve.exponent))
      }
    }
    wrapper.unmount()
  })

  it('persists per device across remounts, and reads the old on/off value as On', async () => {
    localStorage.setItem(NIGHT_VIEW_STORAGE_KEY, '1')
    const first = await openMore()
    expect(toggleOf(first).text()).toBe('Night view On')
    await toggleOf(first).trigger('click')
    expect(localStorage.getItem(NIGHT_VIEW_STORAGE_KEY)).toBe('2')
    first.unmount()

    const second = await openMore()
    expect(toggleOf(second).text()).toBe('Night view Strong')
    expect(videoFilter(second)).toContain(nightViewFilterId('strong'))
    await toggleOf(second).trigger('click')
    second.unmount()

    const third = await openMore()
    expect(toggleOf(third).attributes('aria-pressed')).toBe('false')
    third.unmount()
  })

  it('still works when storage throws (private mode)', async () => {
    const getItem = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('denied') })
    const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('denied') })
    const wrapper = await openMore()
    expect(toggleOf(wrapper).attributes('aria-pressed')).toBe('false')
    await toggleOf(wrapper).trigger('click')
    expect(toggleOf(wrapper).attributes('aria-pressed')).toBe('true')
    wrapper.unmount()
    getItem.mockRestore()
    setItem.mockRestore()
  })

  it('Volume steps to the next boost level', async () => {
    const wrapper = await openMore()
    await wrapper.findAll('button').find(button => button.text().startsWith('Volume'))!.trigger('click')
    expect(viewerMock.setListenBoost).toHaveBeenCalledWith('max')
    wrapper.unmount()
  })
})

describe('night view curves', () => {
  const levels = [0.02, 0.05, 0.1, 0.2, 0.4, 0.8]

  it('lift shadows well beyond the old 2.2x multiplier without clipping a lit room', () => {
    for (const curve of Object.values(NIGHT_VIEW_CURVES)) {
      // A dark-room value of 5% shows at least 3x brighter.
      expect(applyNightViewCurve(curve, 0.05)).toBeGreaterThan(0.15)
      // The old filter hit white at 0.45; these stay below it through 0.8.
      expect(applyNightViewCurve(curve, 0.4)).toBeLessThan(0.75)
      expect(applyNightViewCurve(curve, 0.8)).toBeLessThan(0.95)
      expect(applyNightViewCurve(curve, 0)).toBe(0)
      expect(applyNightViewCurve(curve, 1)).toBe(1)
    }
  })

  it('keep the picture in order (monotonic), and Strong lifts mid-shadows more than On', () => {
    for (const curve of Object.values(NIGHT_VIEW_CURVES)) {
      const shown = levels.map(level => applyNightViewCurve(curve, level))
      for (let index = 1; index < shown.length; index++) expect(shown[index]).toBeGreaterThan(shown[index - 1] - 1e-12)
    }
    for (const level of [0.05, 0.1, 0.2, 0.4]) {
      expect(applyNightViewCurve(NIGHT_VIEW_CURVES.strong, level)).toBeGreaterThan(applyNightViewCurve(NIGHT_VIEW_CURVES.on, level))
    }
  })
})
