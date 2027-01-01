// @vitest-environment happy-dom
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { nextTick, ref, type Ref } from 'vue'

const platform = vi.hoisted(() => ({ name: 'web', plugin: true }))
vi.mock('@capacitor/core', () => ({
  Capacitor: { getPlatform: () => platform.name, isNativePlatform: () => platform.name !== 'web', isPluginAvailable: () => platform.plugin },
  registerPlugin: () => ({})
}))
vi.mock('../utils/monitorApi', async original => ({
  ...await original<typeof import('../utils/monitorApi')>(),
  getNurseries: vi.fn(async () => api.list)
}))
const api = vi.hoisted(() => ({ list: {} as unknown }))

interface FakeViewer {
  id: string
  state: Ref<string>
  error: Ref<string | null>
  audioBlocked: Ref<boolean>
  soundHold: Ref<unknown>
  videoAvailable: Ref<boolean>
  picture: Ref<string>
  resumePicture: ReturnType<typeof vi.fn>
  retryPicture: ReturnType<typeof vi.fn>
  soundAvailable: Ref<boolean>
  nurseryUnavailable: Ref<boolean>
  nurseryCapture: Ref<string | null>
  bytes: number | 'fails' | 'hangs'
  stalled: boolean
  peak: number | null
  setMuted: ReturnType<typeof vi.fn>
  enableAudio: ReturnType<typeof vi.fn>
}
const viewers = vi.hoisted(() => new Map<string, unknown>())
/** Rooms whose iPad is off when the page opens. */
const off = vi.hoisted(() => new Set<string>())
vi.mock('../composables/useMonitorViewer', () => ({
  useMonitorViewer: ({ nursery }: { nursery: { id: string; displayName: string } }) => {
    const viewer = {
      id: nursery.id,
      state: ref('connected'), error: ref(null), audioBlocked: ref(false), talkLine: () => null, hush: () => undefined, talks: ref(null), soundHold: ref(null), soundLevel: async () => .01, videoAvailable: ref(!off.has(nursery.id)), soundAvailable: ref(!off.has(nursery.id)),
      nurseryUnavailable: ref(false), nurseryId: ref(nursery.id), nurseryName: ref(nursery.displayName), nurseryCapture: ref(null), accessRemovedMessage: 'refused',
      picture: ref(off.has(nursery.id) ? 'none' : 'moving'), resumePicture: vi.fn(), retryPicture: vi.fn(),
      bytes: 0 as FakeViewer['bytes'], stalled: false, peak: 0.01 as number | null,
      nativeAudio: false, nativeAudioStopped: ref(false), nativeCantStart: ref(false), nativeError: ref(null), nativeStatus: ref(null),
      connect: vi.fn(async () => undefined), setMuted: vi.fn(),
      tellRoom: vi.fn(() => false), listenToRoom: vi.fn(), setVideoElement: vi.fn(), setAudioElement: vi.fn(), enableAudio: vi.fn(async () => undefined),
      soundReceived: async () => {
        if (!viewer.soundAvailable.value) return null
        if (viewer.bytes === 'fails') throw new Error('gone')
        if (viewer.bytes === 'hangs') return new Promise<never>(() => undefined)
        if (!viewer.stalled) viewer.bytes += 100
        return { bytes: viewer.bytes, peak: viewer.peak }
      }
    }
    viewers.set(nursery.id, viewer)
    return viewer
  }
}))

import { mutedRooms } from '../utils/mutedRooms'
import TwoRooms from '../components/monitor/TwoRooms.vue'
import { TWO_ROOMS_IN_APPS, twoRoomsAvailable, useTwoRooms } from '../composables/useTwoRooms'
import { useNurseries } from '../composables/useNurseries'

enableAutoUnmount(afterEach)
const maya = { id: 'maya', displayName: 'Maya' }
const leo = { id: 'leo', displayName: 'Leo' }
const guest = { id: 'guest', displayName: 'Guest' }
const family = [maya, leo, guest]
const viewer = (id: string) => viewers.get(id) as FakeViewer
const listOf = (...rooms: { id: string; displayName: string; online?: boolean; lastSeenAt?: string }[]) =>
  ({ familyName: '', homeNurseryId: 'maya', canManage: true, nurseries: rooms.map(room => ({ online: true, ...room })) })

describe('two rooms on one screen', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    viewers.clear()
    off.clear()
    mutedRooms.clear()
    useNurseries().forget()
    api.list = listOf(maya, leo)
  })
  afterEach(() => { vi.useRealTimers() })

  const open = async (rooms: readonly [typeof maya, typeof maya] = [maya, leo]) => {
    const wrapper = mount(TwoRooms, { props: { credential: { deviceId: 'd' } as never, rooms } })
    await pass(1_500)
    return wrapper
  }
  const pass = async (ms: number) => { await vi.advanceTimersByTimeAsync(ms); await flushPromises() }
  type Wrapper = Awaited<ReturnType<typeof open>>
  const tile = (wrapper: Wrapper, name: string) => wrapper.get(`section[aria-label="${name}"]`)
  const status = (wrapper: Wrapper, name: string) => tile(wrapper, name).get('.room-strip__status').text()
  /** Its mute switch. */
  const tapSound = (wrapper: Wrapper, name: string) => tile(wrapper, name).get('.room-strip__mute').trigger('click')
  const summary = (wrapper: Wrapper) => wrapper.find('.two-rooms__summary').exists() ? wrapper.get('.two-rooms__summary').text() : null

  it('hears both by default, and shows which are heard', async () => {
    const wrapper = await open()
    expect(viewer('maya').setMuted).toHaveBeenLastCalledWith(false)
    expect(viewer('leo').setMuted).toHaveBeenLastCalledWith(false)
    expect(summary(wrapper)).toBe('Hearing Maya and Leo')
    await tapSound(wrapper, 'Maya')
    expect(viewer('maya').setMuted).toHaveBeenLastCalledWith(true)
    expect(summary(wrapper)).toBe('Hearing Leo only')
    expect(tile(wrapper, 'Maya').get('.room-strip__label').text()).toBe('Muted')
  })

  it('ends on the last choice after quick taps', async () => {
    const wrapper = await open()
    for (const name of ['Maya', 'Leo', 'Maya', 'Leo', 'Leo']) await tapSound(wrapper, name)
    expect(viewer('maya').setMuted).toHaveBeenLastCalledWith(false)
    expect(viewer('leo').setMuted).toHaveBeenLastCalledWith(true)
    await tapSound(wrapper, 'Maya')
    expect(summary(wrapper)).toBe('Every room is muted')
  })

  // tests/roomArming.test.ts expects the same words of one room.
  it.each([
    ['only this room can’t be played', { taken: false, again: false, tap: false, oneRoom: true }, 'Rings after 2 min, but you may not hear it here', 'you may not hear the alarm'],
    ['something took the sound', { taken: true, again: false, tap: false }, 'No ring while the sound is interrupted', 'the alarm can’t ring']
  ])('promises no ring that may not be heard, when %s', async (_, hold, line, words) => {
    localStorage.setItem('riselight-lost-sound-ring-v1', 'on')
    const wrapper = await open()
    viewer('maya').soundHold.value = hold
    viewer('maya').audioBlocked.value = true
    await pass(1_000)
    expect(wrapper.get('[data-testid=ring-line]').text()).toContain(line)
    expect(wrapper.get('[data-testid=tap-to-listen]').text()).toContain(words)
    localStorage.setItem('riselight-lost-sound-ring-v1', 'off')
    await pass(6_000)
  })

  it('never claims sound the browser holds back, and one tap turns on both', async () => {
    const wrapper = await open()
    viewer('maya').audioBlocked.value = true
    viewer('leo').audioBlocked.value = true
    await nextTick()
    expect(summary(wrapper)).toBe('Sound is off until you tap')
    expect(wrapper.find('.room-strip__mute').exists()).toBe(false)
    expect(wrapper.find('[data-testid=listening]').exists()).toBe(false)
    expect(status(wrapper, 'Leo')).toBe('Picture only, no sound yet')
    expect(wrapper.text()).not.toContain('Live')
    const over = wrapper.get('[data-testid=tap-to-listen]')
    expect(over.text()).toContain('Start listening')
    await over.trigger('click')
    expect(viewer('maya').enableAudio).toHaveBeenCalled()
    expect(viewer('leo').enableAudio).toHaveBeenCalled()
  })

  it('warns about a silent room by name, muted or not, and leaves the other alone', async () => {
    const wrapper = await open()
    await tapSound(wrapper, 'Maya')
    viewer('maya').stalled = true
    await pass(5_000)
    expect(status(wrapper, 'Maya')).toBe('No sound arriving')
    expect(tile(wrapper, 'Maya').get('[role=alert]').text()).toContain('No sound from Maya')
    await pass(28_000)
    expect(tile(wrapper, 'Maya').get('[role=alert]').text()).toMatch(/^No sound from Maya since /)
    expect(status(wrapper, 'Leo')).toBe('Live')
    expect(tile(wrapper, 'Leo').find('[role=alert]').exists()).toBe(false)
    viewer('maya').stalled = false
    await pass(2_000)
    expect(status(wrapper, 'Maya')).toBe('Muted')
    expect(tile(wrapper, 'Maya').find('[role=alert]').exists()).toBe(false)
  })

  it.each(['fails', 'hangs'] as const)('still warns when reading the sound %s', async how => {
    const wrapper = await open()
    viewer('leo').bytes = how
    await pass(70_000)
    expect(tile(wrapper, 'Leo').get('[role=alert]').text()).toMatch(/^No sound from Leo since /)
    expect(status(wrapper, 'Maya')).toBe('Live')
  })

  it('stops saying a room is heard the moment its track or connection ends', async () => {
    const wrapper = await open()
    viewer('maya').soundAvailable.value = false
    await nextTick()
    expect(summary(wrapper)).toBe('No sound from Maya. Hearing Leo')
    viewer('leo').state.value = 'reconnecting'
    await nextTick()
    expect(summary(wrapper)).toBe('No sound from Maya or Leo right now')
  })

  it('keeps a room that is off in its place, by name', async () => {
    api.list = listOf(maya, { ...leo, online: false, lastSeenAt: new Date(Date.now() - 5 * 60_000).toISOString() })
    off.add('leo')
    const wrapper = await open()
    expect(status(wrapper, 'Leo')).toBe('Off · last seen 5 min ago')
    expect(tile(wrapper, 'Leo').get('.room-tile__words').text()).toContain('Leo is off')
    expect(tile(wrapper, 'Maya').find('.room-tile__words').exists()).toBe(false)
    expect(status(wrapper, 'Maya')).toBe('Live')
    await pass(31_000)
    expect(tile(wrapper, 'Leo').get('[role=alert]').text()).toMatch(/^Nothing heard from Leo since /)
  })

  it('says a removed room is gone until the parent has seen it, then goes on with the other', async () => {
    const wrapper = await open()
    viewer('leo').error.value = 'Leo was removed, so this phone is not monitoring it.'
    viewer('leo').state.value = 'error'
    viewer('leo').nurseryUnavailable.value = true
    await nextTick()
    expect(tile(wrapper, 'Leo').get('[role=alert]').text()).toContain('Leo was removed')
    expect(status(wrapper, 'Maya')).toBe('Live')
    expect(wrapper.emitted('single')).toBeUndefined()
    await tile(wrapper, 'Leo').get('.room-tile__button').trigger('click')
    expect(wrapper.emitted('single')).toEqual([[maya]])
  })

  it('goes on with the room that is left, also when the other was enlarged', async () => {
    const wrapper = await open()
    await tile(wrapper, 'Maya').get('.room-picture__tap').trigger('click')
    viewer('maya').nurseryUnavailable.value = true
    await nextTick()
    await tile(wrapper, 'Maya').get('.room-tile__button').trigger('click')
    expect(wrapper.emitted('single')).toEqual([[leo]])
  })

  it('says when a picture is frozen, by room, and a tap tries it again', async () => {
    const wrapper = await open()
    expect(tile(wrapper, 'Maya').find('.room-picture__retry').exists()).toBe(false)
    viewer('maya').picture.value = 'frozen'
    await nextTick()
    expect(status(wrapper, 'Maya')).toBe('Picture frozen')
    expect(status(wrapper, 'Leo')).toBe('Live')
    await tile(wrapper, 'Maya').get('.room-picture__retry').trigger('click')
    await tile(wrapper, 'Maya').get('.room-picture__tap').trigger('click')
    expect(viewer('maya').retryPicture).toHaveBeenCalledTimes(1)
    expect(viewer('maya').resumePicture).toHaveBeenCalledTimes(1)
    expect(viewer('leo').retryPicture).not.toHaveBeenCalled()
    expect(viewer('leo').resumePicture).not.toHaveBeenCalled()
  })

  it('doesn\'t call a room live or heard while its microphone can\'t be checked', async () => {
    const wrapper = await open()
    viewer('leo').peak = null
    await pass(1_000)
    expect(status(wrapper, 'Leo')).toBe('Microphone not checked')
    expect(tile(wrapper, 'Leo').get('.room-strip__label').text()).toBe('Mute')
    expect(summary(wrapper)).toBe("Hearing Maya. Playing Leo, but this phone can't check the microphone")
    await pass(60_000)
    expect(tile(wrapper, 'Leo').find('[role=alert]').exists()).toBe(false)
  })

  it('enlarges a tapped room and goes back on the next tap', async () => {
    const wrapper = await open()
    await tile(wrapper, 'Leo').get('.room-picture__tap').trigger('click')
    expect(tile(wrapper, 'Leo').classes()).toContain('room-tile--large')
    expect(tile(wrapper, 'Maya').classes()).toContain('room-tile--small')
    await tile(wrapper, 'Leo').get('.room-picture__tap').trigger('click')
    expect(tile(wrapper, 'Maya').classes()).toContain('room-tile--half')
  })

  it('lets a third room take one place without restarting the other, and hears it even in the place of a muted one', async () => {
    api.list = listOf(...family)
    const wrapper = await open()
    const before = viewer('maya')
    await tile(wrapper, 'Leo').get('select').setValue('guest')
    await tapSound(wrapper, 'Leo')
    expect(wrapper.emitted('replace')).toEqual([['leo', guest]])
    await wrapper.setProps({ rooms: [maya, guest] })
    await pass(1_500)
    expect(viewer('maya')).toBe(before)
    expect(summary(wrapper)).toBe('Hearing Maya and Guest')
  })

  it('hands over once when the phone itself lost access', async () => {
    const wrapper = await open()
    viewer('maya').error.value = 'refused'
    await nextTick()
    expect(wrapper.emitted('refused')).toHaveLength(1)
  })
})

describe('which two rooms', () => {
  beforeEach(() => { localStorage.clear(); platform.name = 'web'; platform.plugin = true })

  it('pairs the current room with the next one, and comes back after a reload', () => {
    const first = useTwoRooms()
    expect(first.start('phone', 'leo', family)).toBe(true)
    expect(first.rooms.value).toEqual([maya, leo])
    const reloaded = useTwoRooms()
    expect(reloaded.restore('phone')).toBe(true)
    expect(reloaded.rooms.value).toEqual([maya, leo])
    expect(useTwoRooms().restore('another pairing')).toBe(false)
  })

  it('remembers the room last shown alongside, but not that it was on once closed', () => {
    const rooms = useTwoRooms()
    rooms.start('phone', 'maya', family)
    rooms.replace('phone', 'leo', guest)
    expect(rooms.rooms.value).toEqual([maya, guest])
    rooms.replace('phone', 'guest', maya)
    expect(rooms.rooms.value).toEqual([maya, guest])
    rooms.stop('phone')
    expect(useTwoRooms().restore('phone')).toBe(false)
    rooms.start('phone', 'maya', family)
    expect(rooms.rooms.value).toEqual([maya, guest])
  })

  it('keeps the room on screen, also when the list says it is off, and next to it takes one that is on first', () => {
    const list = [{ ...maya, online: false }, { ...leo, online: true }, { ...guest, online: true }]
    const rooms = useTwoRooms()
    rooms.start('phone', 'maya', family)
    expect(rooms.rooms.value).toEqual([maya, leo])
    rooms.start('phone', 'maya', list)
    expect(rooms.rooms.value!.map(room => room.id)).toEqual(['maya', 'leo'])
    rooms.start('phone', 'maya', [{ ...maya, online: false }, { ...leo, online: false }, { ...guest, online: true }])
    expect(rooms.rooms.value!.map(room => room.id)).toEqual(['maya', 'guest'])
    rooms.start('phone', 'guest', [{ ...maya, online: false }, { ...leo, online: false }, { ...guest, online: true }])
    expect(rooms.rooms.value!.map(room => room.id)).toEqual(['maya', 'guest'])
  })

  it('lets go of the room on screen only if nothing comes from it and it is off, while two others are on', () => {
    const rooms = useTwoRooms()
    const show = (online: boolean | null) => {
      rooms.start('phone', 'maya', [{ ...maya, online }, { ...leo, online: true }, { ...guest, online: true }], false)
      return rooms.rooms.value!.map(room => room.id)
    }
    expect(show(false)).toEqual(['leo', 'guest'])
    expect(show(true)).toContain('maya')
    expect(show(null)).toContain('maya')
    rooms.start('phone', 'maya', [{ ...maya, online: false }, { ...leo, online: false }], false)
    expect(rooms.rooms.value!.map(room => room.id)).toEqual(['maya', 'leo'])
  })

  it('needs two rooms, and survives damaged storage', () => {
    expect(useTwoRooms().start('phone', 'maya', [maya])).toBe(false)
    for (const stored of ['nonsense', '{"deviceId":"phone","on":true}', '{"deviceId":"phone","on":true,"rooms":[{"id":"a"},7]}']) {
      localStorage.setItem('riselight-monitor-two-rooms-v1', stored)
      expect(useTwoRooms().restore('phone')).toBe(false)
    }
  })

  it('is on in the iPhone app', () => {
    platform.name = 'ios'
    expect(twoRoomsAvailable()).toBe(true)
    expect(useTwoRooms().start('phone', 'maya', family)).toBe(true)
    expect(useTwoRooms().restore('phone')).toBe(true)
  })

  it.each([['android', true], ['ios', false]])('stays off in the %s app (native audio: %s), even if it was left on', (name, plugin) => {
    useTwoRooms().start('phone', 'maya', family)
    platform.name = name
    platform.plugin = plugin
    expect(TWO_ROOMS_IN_APPS.android).toBe(false)
    expect(twoRoomsAvailable()).toBe(false)
    expect(useTwoRooms().restore('phone')).toBe(false)
    expect(useTwoRooms().start('phone', 'maya', family)).toBe(false)
  })
})
