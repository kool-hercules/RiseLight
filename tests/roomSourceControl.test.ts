// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from 'vitest'

const liveKit = vi.hoisted(() => {
  class Room {
    static last: Room
    state = 'connected'
    handlers = new Map<string, (...args: unknown[]) => void>()
    remoteParticipants = new Map<string, { identity: string; metadata?: string; trackPublications: Map<string, unknown> }>()
    localParticipant = { permissions: { canPublishData: true }, publishData: vi.fn(async (..._sent: unknown[]) => undefined) }
    disconnect = vi.fn()
    constructor() { Room.last = this }
    on(event: string, handler: (...args: unknown[]) => void) { this.handlers.set(event, handler); return this }
  }
  return { Room }
})
vi.mock('livekit-client', () => ({ Room: liveKit.Room, RoomEvent: { DataReceived: 'data' }, DisconnectReason: {}, Track: { Kind: {} } }))
import { CAPTURE_TOPIC, encodeCapture } from '../utils/nurseryStatus'
import { CONTROL_TOPIC, encodeControl } from '../utils/roomControl/messages'
import { createLiveKitSource, type RoomSourceEvents } from '../utils/roomSource'
import { encodeTalk, TALK_TOPIC } from '../utils/talk/talkMessages'

// Since phones may send data in the room, a phone listens to the iPad alone.

const pad = { identity: 'pad:video', metadata: '{"role":"monitor"}', trackPublications: new Map() }
const phone = { identity: 'dad:video', metadata: '{"role":"viewer"}', trackPublications: new Map() }
const events = { nurserySays: vi.fn(), controlSays: vi.fn() }
const source = () => createLiveKitSource({ wsUrl: '', token: '', pictureOnly: false, pictureWanted: () => true }, events as unknown as RoomSourceEvents)
beforeEach(() => { vi.clearAllMocks() })

it('believes no other phone', () => {
  source()
  const say = liveKit.Room.last.handlers.get('data')!
  const [report, state] = [encodeCapture('blocked'), encodeControl({ type: 'control', refused: 'access' })]
  for (const from of [phone, { ...phone, metadata: undefined }, undefined]) say(state, from, 0, CONTROL_TOPIC)
  say(report, phone, 0, CAPTURE_TOPIC)
  expect(events.controlSays).not.toHaveBeenCalled()
  expect(events.nurserySays).not.toHaveBeenCalled()
  say(state, pad, 0, CONTROL_TOPIC)
  say(report, pad, 0, CAPTURE_TOPIC)
  expect(events.controlSays).toHaveBeenCalledWith({ type: 'control', refused: 'access' })
  expect(events.nurserySays).toHaveBeenCalledWith('blocked')
})

it('believes a sender whose role can’t be read only about the camera', () => {
  const own = source()
  const say = liveKit.Room.last.handlers.get('data')!
  liveKit.Room.last.remoteParticipants.set('pad', { ...pad, attributes: { talk: 'ready' } } as typeof pad)
  const heard = vi.fn()
  own.talk!()!.listen(heard)
  const talk = { type: 'talk-heard', id: 'x', heard: true } as const
  for (const metadata of [undefined, 'null', 'x', '{}']) {
    const from = { ...pad, metadata }
    vi.clearAllMocks()
    say(encodeCapture('blocked'), from, 0, CAPTURE_TOPIC)
    say(encodeControl({ type: 'control', refused: 'access' }), from, 0, CONTROL_TOPIC)
    say(encodeTalk(talk), from, 0, TALK_TOPIC)
    expect(events.nurserySays).toHaveBeenCalledWith('blocked')
    expect(events.controlSays).not.toHaveBeenCalled()
    expect(heard).not.toHaveBeenCalled()
  }
  say(encodeTalk(talk), pad, 0, TALK_TOPIC)
  expect(heard).toHaveBeenCalledWith(talk)
})

it('asks the iPad alone, and nothing where it isn’t there or this phone may not', () => {
  const own = source()
  const room = liveKit.Room.last
  room.remoteParticipants.set('dad', phone)
  expect(own.tell!({ type: 'control', ask: 'state' })).toBe(false)
  room.remoteParticipants.set('pad', pad)
  expect(own.tell!({ type: 'control', ask: 'state' })).toBe(true)
  expect(room.localParticipant.publishData.mock.calls[0]![1]).toMatchObject({ topic: CONTROL_TOPIC, destinationIdentities: ['pad:video'] })
  room.localParticipant.permissions.canPublishData = false
  expect(own.tell!({ type: 'control', ask: 'state' })).toBe(false)
  room.localParticipant.permissions.canPublishData = true
  own.leave()
  expect(own.tell!({ type: 'control', ask: 'state' })).toBe(false)
  expect(room.localParticipant.publishData).toHaveBeenCalledTimes(1)
})
