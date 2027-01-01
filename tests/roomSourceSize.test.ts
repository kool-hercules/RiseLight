import { beforeEach, describe, expect, it, vi } from 'vitest'

// Which of the iPad's copies a phone asks LiveKit for.

const rooms = vi.hoisted(() => {
  class FakeRoom {
    static last: FakeRoom
    handlers = new Map<string, (...args: unknown[]) => void>()
    remoteParticipants = new Map<string, { trackPublications: Map<string, unknown> }>()
    connect = async () => undefined
    disconnect = async () => undefined
    constructor () { FakeRoom.last = this }
    on (event: string, handler: (...args: unknown[]) => void) { this.handlers.set(event, handler); return this }
  }
  return { FakeRoom }
})
vi.mock('livekit-client', () => ({
  Room: rooms.FakeRoom, RoomEvent: { TrackSubscribed: 'subscribed', TrackPublished: 'published' }, DisconnectReason: {},
  Track: { Kind: { Audio: 'audio', Video: 'video' } }, VideoQuality: { LOW: 0, MEDIUM: 1, HIGH: 2 }
}))
import { createLiveKitSource } from '../utils/roomSource'

describe('the size of a picture from LiveKit', () => {
  let small: boolean
  let source: ReturnType<typeof createLiveKitSource>
  const publication = () => ({ kind: 'video', setSubscribed: vi.fn(), setVideoQuality: vi.fn() })
  const arrive = (one: ReturnType<typeof publication>) => {
    rooms.FakeRoom.last.remoteParticipants.set('iPad', { trackPublications: new Map([['camera', one]]) })
    rooms.FakeRoom.last.handlers.get('subscribed')!({ kind: 'video' }, one)
  }
  beforeEach(() => {
    small = false
    source = createLiveKitSource({ wsUrl: '', token: '', pictureOnly: true, pictureWanted: () => true, pictureSmall: () => small }, { track: vi.fn() } as never)
  })

  it('is the middle one in the small window only, and is asked for once', () => {
    const one = publication()
    arrive(one)
    source.setPictureWanted(true)
    expect(one.setVideoQuality).not.toHaveBeenCalled()
    small = true
    source.setPictureWanted(true)
    source.setPictureWanted(true)
    expect(one.setVideoQuality.mock.calls).toEqual([[1]])
    small = false
    source.setPictureWanted(true)
    expect(one.setVideoQuality.mock.calls).toEqual([[1], [2]])
  })

  it('is the middle one at once for a picture that arrives in the window', () => {
    small = true
    const one = publication()
    arrive(one)
    expect(one.setVideoQuality.mock.calls).toEqual([[1]])
  })

  it('is full again after the window was closed behind another app', () => {
    const one = publication()
    arrive(one)
    small = true
    source.setPictureWanted(true)
    small = false
    source.setPictureWanted(false)
    source.setPictureWanted(true)
    expect(one.setVideoQuality.mock.calls).toEqual([[1], [2]])
  })
})
