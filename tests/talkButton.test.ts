// @vitest-environment happy-dom
import { mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ref } from 'vue'
import type { TalkAnswer, TalkRequest } from '../utils/talk/talkMessages'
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

const room = (path: TalkLine['path'] = 'direct', says: 'ready' | 'busy' | null = 'ready') => {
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
  const point = (type: string, pointerId = 1, on: EventTarget = window) => on.dispatchEvent(new PointerEvent(type, { pointerId, button: 0, bubbles: true }))
  return {
    wrapper, viewer, sent, now, lines, tell: ears.tell, words: () => button().text(),
    press: () => point('pointerdown', 1, button().element), release: (pointerId = 1) => point('pointerup', pointerId),
    offer: () => sent.find(message => message.type === 'talk-offer') as Extract<TalkRequest, { type: 'talk-offer' }>,
    say: (message: TalkAnswer) => ears.tell(message)
  }
}
const shown = async (path?: TalkLine['path'], says?: 'ready' | 'busy') => {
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
  liveKit.send.mockReset().mockResolvedValue('TR_1')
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
    await vi.advanceTimersByTimeAsync(1_500)
    expect(track.stop).toHaveBeenCalled()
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
    liveKit.send.mockReturnValue(new Promise(done => { published = done }))
    const { press, release, say, words } = await shown('livekit')
    press()
    await settle()
    expect(liveKit.enter).toHaveBeenCalledWith({ deviceId: 'phone' }, 'maya', 'ipad:nursery')
    expect(liveKit.send).toHaveBeenCalledWith(track)
    say({ type: 'talk-heard', id: 'TR_1', heard: true })
    published('TR_1')
    await settle()
    expect(words()).toBe('Talking. Let go to stop')
    expect(FakePeer.last).toBeNull()
    release()
    expect(track.stop).toHaveBeenCalled()
    expect(liveKit.rest).toHaveBeenCalled()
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
