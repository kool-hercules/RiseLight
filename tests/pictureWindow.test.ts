// @vitest-environment happy-dom
import { mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// A room's picture over other apps: who is sent a picture, and when the window goes.

const native = vi.hoisted(() => ({ there: true, say: (_: { at: string }) => {} }))
vi.mock('@capacitor/core', () => ({
  Capacitor: { isPluginAvailable: () => native.there },
  registerPlugin: () => ({ addListener: async (_: string, listener: typeof native.say) => { native.say = listener } })
}))

const picture = () => {
  const video = document.createElement('video')
  let paused = false
  Object.defineProperties(video, { paused: { get: () => paused }, srcObject: { value: {}, writable: true } })
  video.requestPictureInPicture = vi.fn(async () => {
    const before = window.now
    window.now = video
    before?.dispatchEvent(new Event('leavepictureinpicture'))
    return {} as PictureInPictureWindow
  })
  return Object.assign(video, { stop: () => { paused = true; video.dispatchEvent(new Event('pause')) } })
}
const window = { now: null as HTMLVideoElement | null }

describe('a picture in a small window', () => {
  let own: typeof import('../utils/pictureWindow')
  const exit = vi.fn(async () => {
    const before = window.now
    window.now = null
    before?.dispatchEvent(new Event('leavepictureinpicture'))
  })
  beforeEach(async () => {
    vi.useFakeTimers()
    vi.resetModules()
    native.there = true
    window.now = null
    exit.mockClear()
    Object.defineProperties(document, {
      pictureInPictureEnabled: { value: true, configurable: true },
      pictureInPictureElement: { get: () => window.now, configurable: true },
      exitPictureInPicture: { value: exit, configurable: true },
      visibilityState: { value: 'visible', configurable: true }
    })
    own = await import('../utils/pictureWindow')
  })
  afterEach(() => { vi.useRealTimers() })

  it('is offered only by an app that can say where it is', () => {
    expect(own.canOpenPictureWindow()).toBe(true)
    native.there = false
    expect(own.canOpenPictureWindow()).toBe(false)
  })

  it('goes by the page’s own word where no window was ever opened', () => {
    expect(own.isPictureSeen(null)).toBe(true)
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true })
    expect(own.isPictureSeen(null)).toBe(false)
  })

  it('goes on behind another app for the room in it, and for no other', async () => {
    const [one, two] = [picture(), picture()]
    expect(await own.openPictureWindow(one)).toBe(true)
    native.say({ at: 'away' })
    expect([own.isPictureSeen(one), own.isPictureSeen(two)]).toEqual([true, false])
  })

  it('counts as large on the page only, not in the window or while the app is away', async () => {
    const [one, two] = [picture(), picture()]
    expect(own.isPictureOnPage(one)).toBe(true)
    const changed = vi.fn()
    own.onPictureSeen(changed)
    await own.openPictureWindow(one)
    expect(changed).toHaveBeenCalled()
    expect([own.isPictureOnPage(one), own.isPictureOnPage(two)]).toEqual([false, true])
    native.say({ at: 'away' })
    expect([own.isPictureOnPage(one), own.isPictureOnPage(two)]).toEqual([false, false])
    native.say({ at: 'front' })
    expect(own.isPictureOnPage(one)).toBe(true)
  })

  it('sends nothing once it is closed there, though WebKit still calls the page visible', async () => {
    const one = picture()
    const changed = vi.fn()
    own.onPictureSeen(changed)
    await own.openPictureWindow(one)
    native.say({ at: 'away' })
    changed.mockClear()
    one.stop()
    expect(own.isPictureSeen(one)).toBe(false)
    expect(changed).toHaveBeenCalled()
    native.say({ at: 'front' })
    expect(own.isPictureSeen(one)).toBe(true)
  })

  it.each([
    ['the phone is locked', () => native.say({ at: 'locked' })],
    ['an hour is over', () => vi.advanceTimersByTime(own.WINDOW_LASTS_MS)],
    ['its stream is about to go', (one: HTMLVideoElement) => own.closePictureWindow(one)]
  ])('closes when %s', async (_, happens) => {
    const one = picture()
    await own.openPictureWindow(one)
    native.say({ at: 'away' })
    happens(one)
    expect(exit).toHaveBeenCalledOnce()
    expect(own.isPictureSeen(one)).toBe(false)
  })

  it('puts the picture back on the page when the app is opened again, also by a touch alone', async () => {
    const one = picture()
    for (const back of [() => native.say({ at: 'front' }), () => document.dispatchEvent(new Event('pointerdown'))]) {
      exit.mockClear()
      await own.openPictureWindow(one)
      native.say({ at: 'away' })
      back()
      expect(exit).toHaveBeenCalledOnce()
      expect(own.isPictureSeen(one)).toBe(true)
    }
  })

  it('leaves another room’s window alone', async () => {
    const [one, two] = [picture(), picture()]
    await own.openPictureWindow(one)
    await own.openPictureWindow(two)
    own.closePictureWindow(one)
    expect(exit).not.toHaveBeenCalled()
    native.say({ at: 'away' })
    expect([own.isPictureSeen(one), own.isPictureSeen(two)]).toEqual([false, true])
  })

  it.each([
    ['refuses', async () => { throw new Error('no') }],
    ['never answers', () => new Promise<never>(() => undefined)]
  ])('leaves no frozen picture when iOS %s to close it, and gives the page its picture back', async (_, answer) => {
    const one = picture()
    await own.openPictureWindow(one)
    native.say({ at: 'away' })
    exit.mockImplementationOnce(answer)
    const changed = vi.fn()
    native.say({ at: 'locked' })
    own.onPictureSeen(changed)
    await vi.advanceTimersByTimeAsync(own.EXIT_LIMIT_MS)
    expect(one.srcObject).toBe(null)
    expect(changed).toHaveBeenCalled()
  })

  it('closes again if the phone was locked while it opened', async () => {
    const one = picture()
    let open = () => {}
    one.requestPictureInPicture = () => new Promise(resolve => { open = () => { window.now = one; resolve({} as PictureInPictureWindow) } })
    const opening = own.openPictureWindow(one)
    native.say({ at: 'away' })
    native.say({ at: 'locked' })
    open()
    expect(await opening).toBe(false)
    expect(exit).toHaveBeenCalledOnce()
    expect(own.isPictureSeen(one)).toBe(false)
  })

  it('says so when iOS refuses', async () => {
    const one = picture()
    one.requestPictureInPicture = async () => { throw new Error('no') }
    expect(await own.openPictureWindow(one)).toBe(false)
  })

  it('stands under ••• for each room, and not without background sound', async () => {
    const { provideWatchPlaces } = await import('../composables/useWatchPlaces')
    const { default: Rows } = await import('../components/monitor/PictureWindowRows.vue')
    const open = vi.fn(async () => true)
    const wrapper = mount({
      components: { Rows },
      props: ['sound'],
      setup () { provideWatchPlaces().windows.set(Symbol('room'), { name: 'Nursery', ready: true, open }) },
      template: '<Rows :background-sound="sound" />'
    }, { props: { sound: false } })
    expect(wrapper.get('button').attributes('disabled')).toBeDefined()
    expect(wrapper.text()).toContain('Turn on Background sound first')
    await wrapper.setProps({ sound: true })
    await wrapper.get('button').trigger('click')
    expect(open).toHaveBeenCalledOnce()
    expect(wrapper.text()).toContain('Nursery in a small window')
  })
})
