// @vitest-environment happy-dom
import { mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ref } from 'vue'
import type { RoomTalkState, TalkAnswer, TalkRequest } from '../utils/talk/talkMessages'
import { createTalkEars, type TalkLine } from '../utils/talk/talkLine'

const liveKit = vi.hoisted(() => ({ enter: vi.fn(), rest: vi.fn(), leave: vi.fn(), send: vi.fn() }))
vi.mock('../utils/talk/talkRoom', () => ({ createTalkRoom: () => liveKit }))
import TalkButton from '../components/monitor/TalkButton.vue'

// A press of the button, from the finger to what the iPad is asked, on both paths.

const SDP = 'v=0\r\nm=audio 9 x\r\na=candidate:1 1 udp 1 192.168.1.20 5000 typ host\r\n'
class FakePeer {
  static last: FakePeer | null = null
  iceGatheringState = 'complete'
  connectionState = 'new'
  localDescription = { sdp: SDP }
  onconnectionstatechange: (() => void) | null = null
  remote: string | null = null
  closed = false
  sending: unknown = null
  constructor() { FakePeer.last = this }
  addTransceiver() { return { sender: { replaceTrack: async (track: unknown) => { this.sending = track } } } }
  async setLocalDescription() {}
  async setRemoteDescription({ sdp }: { sdp: string }) { this.remote = sdp }
  async getStats() { return new Map() }
  close() { this.closed = true }
}
class FakeTrack extends EventTarget {
  readyState = 'live'
  stop = vi.fn(() => { this.readyState = 'ended' })
}

let track: FakeTrack
const order: string[] = []
const getUserMedia = vi.fn()
const session = { value: 'playback', get type() { return this.value }, set type(value: string) { order.push(value); this.value = value } }
const mounted: { unmount(): void }[] = []

let at = 0
const room = (path: TalkLine['path'] = 'direct', says: RoomTalkState | null = 'ready') => {
  const ears = createTalkEars()
  const sent: TalkRequest[] = []
  const now = { says }
  const line: TalkLine = {
    path, iPad: () => now.says, listen: ears.listen,
    ...(path === 'direct' ? { say: (message: TalkRequest) => { sent.push(message); return true } } : { nursery: () => 'ipad:nursery' })
  }
  const lines = { current: line as TalkLine | null }
  const viewer = { credential: ref({ deviceId: 'phone' }), nurseryId: ref('maya'), talkLine: () => lines.current, hush: vi.fn((on: boolean) => { order.push(on ? 'hushed' : 'heard again') }) }
  const wrapper = mount(TalkButton, { props: { viewer: viewer as never, name: 'Maya' }, attachTo: document.body })
  mounted.push(wrapper)
  const button = () => wrapper.find('button')
  const timed = <E extends Event>(event: E, after: number): E => Object.defineProperty(event, 'timeStamp', { value: at += after })
  const point = (type: string, pointerId = 1, on: EventTarget = window, after = 0) => on.dispatchEvent(timed(new PointerEvent(type, { pointerId, button: 0, bubbles: true }), after))
  const click = (after: number) => button().element.dispatchEvent(timed(new MouseEvent('click', { bubbles: true }), after))
  return {
    wrapper, viewer, sent, now, lines, tell: ears.tell, words: () => button().text(),
    /** A finger: it takes its time. */
    press: () => { point('pointerdown', 1, button().element, 0) }, release: (pointerId = 1, after = 500) => point('pointerup', pointerId, window, after),
    /** VoiceOver's double tap: all at once. */
    doubleTap: () => { at += 2_000; point('pointerdown', 1, button().element, 0); point('pointerup', 1, window, 1); click(1) },
    click: (after = 2_000) => click(after),
    offer: () => sent.find(message => message.type === 'talk-offer') as Extract<TalkRequest, { type: 'talk-offer' }>,
    say: (message: TalkAnswer) => ears.tell(message)
  }
}
const shown = async (path?: TalkLine['path'], says?: RoomTalkState) => {
  const made = room(path, says)
  await vi.advanceTimersByTimeAsync(1_000)
  return made
}
const settle = () => vi.advanceTimersByTimeAsync(20)

beforeEach(() => {
  vi.useFakeTimers()
  order.length = 0
  track = new FakeTrack()
  FakePeer.last = null
  getUserMedia.mockReset().mockImplementation(async () => { order.push('microphone'); return { getAudioTracks: () => [track] } })
  liveKit.send.mockReset().mockImplementation(async (_track, named) => { named('TR_1') })
  liveKit.enter.mockReset().mockResolvedValue({ send: liveKit.send })
  liveKit.rest.mockReset()
  liveKit.leave.mockReset()
  session.value = 'playback'
  vi.stubGlobal('RTCPeerConnection', FakePeer)
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia } })
  Object.defineProperty(navigator, 'audioSession', { configurable: true, value: session })
})
afterEach(() => {
  for (const wrapper of mounted.splice(0)) wrapper.unmount()
  Reflect.deleteProperty(document, 'visibilityState')
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('hold to talk', () => {
  it('is there only once the iPad says that it can be talked to, and asks for no microphone by itself', async () => {
    const { wrapper, now } = room('direct', null)
    await vi.advanceTimersByTimeAsync(3_000)
    expect(wrapper.find('button').exists()).toBe(false)
    now.says = 'ready'
    await vi.advanceTimersByTimeAsync(1_000)
    expect(wrapper.find('button').text()).toBe('Hold to talk')
    expect(getUserMedia).not.toHaveBeenCalled()
  })

  it('hushes the room before the microphone opens, and says it is heard only when the iPad does', async () => {
    const { press, release, words, offer, say, sent, viewer } = await shown()
    order.length = 0
    press()
    await settle()
    expect(order).toEqual(['hushed', 'play-and-record', 'microphone'])
    expect(words()).toBe('Wait…')
    const { id } = offer()
    say({ type: 'talk-answer', id, sdp: SDP })
    await settle()
    expect(FakePeer.last).toMatchObject({ remote: SDP, sending: track })
    expect(words()).toBe('Wait…')
    say({ type: 'talk-heard', id: 'another', heard: true })
    await settle()
    expect(words()).toBe('Wait…')
    say({ type: 'talk-heard', id, heard: true })
    await settle()
    expect(words()).toBe('Talking. Let go to stop')
    release()
    // At once, not after anything that has to be waited for.
    expect(track.stop).toHaveBeenCalled()
    expect(FakePeer.last!.closed).toBe(true)
    expect(sent.at(-1)).toEqual({ type: 'talk-end', id })
    expect(viewer.hush).toHaveBeenLastCalledWith(false)
    expect(session.value).not.toBe('play-and-record')
    await settle()
    expect(words()).toBe('Hold to talk')
  })

  it('says so when the room does not hear the parent, and when it does again', async () => {
    const { press, words, offer, say } = await shown()
    press()
    await vi.advanceTimersByTimeAsync(3_000)
    expect(words()).toBe('They can’t hear you')
    const { id } = offer()
    say({ type: 'talk-heard', id, heard: true })
    await settle()
    expect(words()).toBe('Talking. Let go to stop')
    await vi.advanceTimersByTimeAsync(3_000)
    expect(words()).toBe('They can’t hear you')
    expect(track.stop).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(12_000)
    expect(track.stop).toHaveBeenCalled()
  })

  it.each<[string, (made: Awaited<ReturnType<typeof shown>>) => void]>([
    ['the page is hidden', () => { Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' }); document.dispatchEvent(new Event('visibilitychange')) }],
    ['the page is left', () => { window.dispatchEvent(new Event('pagehide')) }],
    ['the window loses the keyboard', () => { window.dispatchEvent(new Event('blur')) }],
    ['the browser takes the touch away', () => { window.dispatchEvent(new PointerEvent('pointercancel', { pointerId: 1 })) }],
    ['the path to the room is lost', ({ lines }) => { lines.current = null }],
    ['the path to the room changes', ({ lines }) => { lines.current = { ...lines.current! } }],
    ['another room is opened', ({ viewer }) => { viewer.nurseryId.value = 'leo' }],
    ['a call takes the microphone', () => { track.dispatchEvent(new Event('ended')) }],
    ['the phone silences the microphone', () => { track.dispatchEvent(new Event('mute')) }],
    ['the iPad refuses', ({ say, offer }) => say({ type: 'talk-refused', id: offer().id, why: 'busy' })],
    ['the room leaves the screen', ({ wrapper }) => wrapper.unmount()]
  ])('turns the microphone off when %s, though the finger stays', async (_, happens) => {
    const made = await shown()
    made.press()
    await settle()
    expect(track.stop).not.toHaveBeenCalled()
    happens(made)
    await vi.advanceTimersByTimeAsync(300)
    expect(track.stop).toHaveBeenCalled()
    expect(made.viewer.hush).toHaveBeenLastCalledWith(false)
    await vi.advanceTimersByTimeAsync(5_000)
    expect(getUserMedia).toHaveBeenCalledOnce()
  })

  it('stops after a minute', async () => {
    const { press, offer, say } = await shown()
    press()
    await settle()
    for (let second = 0; second < 59; second++) { say({ type: 'talk-heard', id: offer().id, heard: true }); await vi.advanceTimersByTimeAsync(1_000) }
    expect(track.stop).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(4_500)
    expect(track.stop).toHaveBeenCalled()
  })

  it('says to wait once the iPad has ended the longest talk, and opens no microphone until it may', async () => {
    const { press, release, offer, say, now, words } = await shown()
    press()
    await settle()
    say({ type: 'talk-refused', id: offer().id, why: 'pause' })
    now.says = 'pause'
    expect(track.stop).toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(8_000)
    expect(words()).toBe('Wait a moment to talk again')
    release()
    press()
    await settle()
    expect(getUserMedia).toHaveBeenCalledOnce()
    release()
    now.says = 'ready'
    await vi.advanceTimersByTimeAsync(7_000)
    expect(words()).toBe('Hold to talk')
  })

  it('lets the same parent go on at once, though the iPad still calls itself busy', async () => {
    const { press, release, now, words } = await shown()
    press()
    await settle()
    now.says = 'busy'
    release()
    await vi.advanceTimersByTimeAsync(1_000)
    expect(words()).toBe('Hold to talk')
    press()
    await settle()
    expect(getUserMedia).toHaveBeenCalledTimes(2)
    release()
    await vi.advanceTimersByTimeAsync(4_000)
    expect(words()).toBe('Someone else is talking')
  })

  it('leaves the phone’s sound to the press that came after one whose microphone was still opening', async () => {
    const waiting: ((stream: unknown) => void)[] = []
    getUserMedia.mockImplementation(() => new Promise(done => { waiting.push(done) }))
    const { press, release, offer } = await shown()
    press()
    await settle()
    release()
    press()
    await settle()
    const first = new FakeTrack()
    order.length = 0
    waiting[0]!({ getAudioTracks: () => [first] })
    await settle()
    expect(first.stop).toHaveBeenCalled()
    expect(order).toEqual([])
    expect(session.value).toBe('play-and-record')
    waiting[1]!({ getAudioTracks: () => [track] })
    await settle()
    expect(offer()).toBeTruthy()
    release()
    expect(session.value).not.toBe('play-and-record')
  })

  it('can’t be held while somebody else talks, also when the iPad says that its microphone works', async () => {
    const { press, words } = await shown('direct', 'busy-alive')
    expect(words()).toBe('Someone else is talking')
    press()
    await settle()
    expect(getUserMedia).not.toHaveBeenCalled()
  })

  it('starts with one double tap of VoiceOver and stops with the next', async () => {
    const { doubleTap, offer, say, words } = await shown()
    doubleTap()
    await settle()
    expect(track.stop).not.toHaveBeenCalled()
    say({ type: 'talk-heard', id: offer().id, heard: true })
    await settle()
    expect(words()).toBe('Talking. Tap to stop')
    doubleTap()
    expect(track.stop).toHaveBeenCalled()
    await settle()
    expect(words()).toBe('Hold to talk')
    expect(getUserMedia).toHaveBeenCalledOnce()
    doubleTap()
    await settle()
    expect(getUserMedia).toHaveBeenCalledTimes(2)
  })

  it.each([[39, true], [41, false], [90, false]])('takes a press of %i ms for a double tap of VoiceOver: %s', async (ms, goesOn) => {
    const { press, release } = await shown()
    press()
    await settle()
    release(1, ms)
    await settle()
    expect(track.stop.mock.calls.length === 0).toBe(goesOn)
  })

  it('does the same for a click without a press, within the same limits', async () => {
    const { click, offer, say } = await shown()
    click()
    await settle()
    expect(track.stop).not.toHaveBeenCalled()
    click()
    expect(track.stop).toHaveBeenCalled()
    track = new FakeTrack()
    click()
    await settle()
    for (let second = 0; second < 59; second++) { say({ type: 'talk-heard', id: offer().id, heard: true }); await vi.advanceTimersByTimeAsync(1_000) }
    await vi.advanceTimersByTimeAsync(20_000)
    expect(track.stop).toHaveBeenCalled()
  })

  it('never keeps the microphone on after a finger’s quick tap', async () => {
    const { press, release, click } = await shown()
    press()
    await settle()
    release()
    click(1)
    await settle()
    expect(track.stop).toHaveBeenCalled()
    expect(getUserMedia).toHaveBeenCalledOnce()
  })

  it('goes silent here when the room is left, with nothing left running', async () => {
    const { doubleTap, wrapper, viewer } = await shown()
    doubleTap()
    await settle()
    wrapper.unmount()
    expect(track.stop).toHaveBeenCalled()
    expect(viewer.hush).toHaveBeenLastCalledWith(false)
  })

  it('never leaves on a microphone that opens after the parent let go, and asks the iPad for nothing', async () => {
    let allow!: (stream: unknown) => void
    getUserMedia.mockReturnValue(new Promise(done => { allow = done }))
    const { press, release, sent, words } = await shown()
    press()
    await settle()
    release()
    allow({ getAudioTracks: () => [track] })
    await settle()
    expect(track.stop).toHaveBeenCalled()
    expect(sent.some(({ type }) => type === 'talk-offer')).toBe(false)
    expect(session.value).not.toBe('play-and-record')
    expect(words()).toBe('Hold to talk')
  })

  it.each([[true], [false]])('says what to allow when the microphone is refused (still held: %s)', async held => {
    let refuse!: (cause: unknown) => void
    getUserMedia.mockReturnValue(new Promise((_, fail) => { refuse = fail }))
    const { press, release, words, viewer } = await shown()
    press()
    if (!held) release()
    refuse(new DOMException('no', 'NotAllowedError'))
    await settle()
    expect(words()).toBe('Allow the microphone to talk')
    expect(viewer.hush).toHaveBeenLastCalledWith(false)
  })

  it('opens no microphone while somebody else talks', async () => {
    const { press, words } = await shown('direct', 'busy')
    expect(words()).toBe('Someone else is talking')
    press()
    await settle()
    expect(getUserMedia).not.toHaveBeenCalled()
  })

  it('talks to one room at a time, and only another finger’s end does not stop it', async () => {
    const [one, two] = [await shown(), await shown()]
    one.press()
    two.press()
    await settle()
    expect(getUserMedia).toHaveBeenCalledOnce()
    expect(two.viewer.hush).not.toHaveBeenCalled()
    expect(two.sent).toEqual([])
    one.release(7)
    expect(track.stop).not.toHaveBeenCalled()
    one.release()
    expect(track.stop).toHaveBeenCalled()
  })

  it('goes through LiveKit for that iPad alone, and believes an answer that was faster than its own', async () => {
    let published!: (sid: string) => void
    liveKit.send.mockImplementation((_track, named) => { published = named; return new Promise(() => undefined) })
    const { press, release, say, words } = await shown('livekit')
    press()
    await settle()
    expect(liveKit.enter).toHaveBeenCalledWith({ deviceId: 'phone' }, 'maya', 'ipad:nursery')
    expect(liveKit.send).toHaveBeenCalledWith(track, expect.any(Function))
    say({ type: 'talk-heard', id: 'TR_1', heard: true })
    published('TR_1')
    await settle()
    expect(words()).toBe('Talking. Let go to stop')
    expect(FakePeer.last).toBeNull()
    // A full reconnect: the iPad plays it under its new name, and may say so first.
    say({ type: 'talk-heard', id: 'TR_1', heard: false })
    await settle()
    expect(words()).toBe('They can’t hear you')
    say({ type: 'talk-heard', id: 'TR_2', heard: true })
    published('TR_2')
    await settle()
    expect(words()).toBe('Talking. Let go to stop')
    release()
    expect(track.stop).toHaveBeenCalled()
    expect(liveKit.rest).toHaveBeenCalled()
  })

  it('leaves the connection it talks on when the page is hidden or the room changes', async () => {
    const { viewer } = await shown('livekit')
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' })
    document.dispatchEvent(new Event('visibilitychange'))
    expect(liveKit.leave).toHaveBeenCalledOnce()
    viewer.nurseryId.value = 'leo'
    await settle()
    expect(liveKit.leave).toHaveBeenCalledTimes(2)
  })

  it('works with the keyboard, once per press', async () => {
    const { wrapper } = await shown()
    await wrapper.find('button').trigger('keydown', { key: ' ' })
    await wrapper.find('button').trigger('keydown', { key: ' ', repeat: true })
    await settle()
    expect(getUserMedia).toHaveBeenCalledOnce()
    await wrapper.find('button').trigger('keyup', { key: ' ' })
    expect(track.stop).toHaveBeenCalled()
  })
})
