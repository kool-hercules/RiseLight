import { beforeEach, describe, expect, it, vi } from 'vitest'
import { followRoomTalk } from '../utils/talk/roomTalk'
import { decodeTalk, type TalkAnswer } from '../utils/talk/talkMessages'
import type { Turn } from '../utils/talk/talkSpeaker'

const RoomEvent = { TrackPublished: 'published', TrackUnpublished: 'unpublished', TrackSubscribed: 'subscribed', TrackUnsubscribed: 'unsubscribed', ParticipantConnected: 'joined', ParticipantDisconnected: 'left', Disconnected: 'closed' }

describe('a parent’s voice through LiveKit, on the iPad', () => {
  const handlers = new Map<string, (...args: unknown[]) => void>()
  const publishData = vi.fn(async (_data: Uint8Array, _to: { destinationIdentities: string[] }) => undefined)
  const setAttributes = vi.fn(async () => undefined)
  const remoteParticipants = new Map<string, object>()
  let turn: Turn | null = null
  const speaker = {
    begin: vi.fn(async (next: Turn) => { if (turn) return false; turn = next; return true }),
    play: vi.fn(), end: vi.fn((id: string) => { if (turn?.id !== id) return; const ending = turn; turn = null; ending.over() }),
    isBusy: () => turn !== null, state: () => turn ? 'busy' as const : 'ready' as const, allow: vi.fn(), close: vi.fn()
  }
  let talk: ReturnType<typeof followRoomTalk>
  beforeEach(() => {
    vi.clearAllMocks()
    handlers.clear()
    remoteParticipants.clear()
    turn = null
    talk = followRoomTalk({ on: (event: string, run: () => void) => handlers.set(event, run), remoteParticipants, localParticipant: { publishData, setAttributes } } as never, RoomEvent as never, speaker)
  })
  const publish = async (identity: string, trackSid = 'T1', kind = 'audio') => {
    const publication = { trackSid, kind, setSubscribed: vi.fn() }
    const participant = { identity, trackPublications: new Map([[trackSid, publication]]) }
    remoteParticipants.set(identity, participant)
    handlers.get('published')!(publication, participant)
    await Promise.resolve()
    await Promise.resolve()
    return publication
  }

  it('takes the microphone of a phone that watches, and plays it', async () => {
    remoteParticipants.set('mom:video', {})
    const publication = await publish('mom:talk')
    expect(publication.setSubscribed).toHaveBeenCalledWith(true)
    const mediaStreamTrack = {}
    handlers.get('subscribed')!({ mediaStreamTrack }, publication)
    expect(speaker.play).toHaveBeenCalledWith('T1', mediaStreamTrack, expect.any(Function))
    turn!.say({ type: 'talk-heard', id: 'T1', heard: true })
    const [data, to] = publishData.mock.calls[0]
    expect(decodeTalk(data)).toEqual({ type: 'talk-heard', id: 'T1', heard: true } satisfies TalkAnswer)
    // Only that phone is told, on the connection it watches on.
    expect(to.destinationIdentities).toEqual(['mom:video'])
    handlers.get('unpublished')!(publication)
    expect(turn).toBeNull()
    expect(publication.setSubscribed).toHaveBeenLastCalledWith(false)
  })

  it.each([
    ['a phone that doesn’t watch', 'mom:talk', 'audio', ['dad:video']],
    ['a connection that isn’t for talking', 'mom:video', 'audio', []],
    ['a picture', 'mom:talk', 'video', ['mom:video']]
  ])('takes nothing from %s', async (_what, identity, kind, others) => {
    for (const other of others) remoteParticipants.set(other, {})
    const publication = await publish(identity, 'T1', kind)
    expect(publication.setSubscribed).not.toHaveBeenCalled()
    expect(speaker.begin).not.toHaveBeenCalled()
  })

  it('ends it when that phone stops watching, and not when another leaves', async () => {
    remoteParticipants.set('mom:video', {}).set('dad:video', {})
    await publish('mom:talk')
    remoteParticipants.delete('dad:video')
    handlers.get('left')!()
    expect(turn).not.toBeNull()
    remoteParticipants.delete('mom:video')
    handlers.get('left')!()
    expect(turn).toBeNull()
  })

  it('leaves the one who talks alone when another phone tries, and starts over for the same phone', async () => {
    remoteParticipants.set('mom:video', {}).set('dad:video', {})
    await publish('mom:talk')
    const other = await publish('dad:talk', 'T2')
    expect(other.setSubscribed).not.toHaveBeenCalledWith(true)
    handlers.get('unpublished')!(other)
    expect(turn!.id).toBe('T1')
    const again = await publish('mom:talk', 'T3')
    expect(turn!.id).toBe('T3')
    expect(again.setSubscribed).toHaveBeenCalledWith(true)
  })

  it('tells phones that it can be talked to, and when somebody does', () => {
    void talk.tell('ready')
    expect(setAttributes).toHaveBeenLastCalledWith({ talk: 'ready' })
    void talk.tell('busy')
    expect(setAttributes).toHaveBeenLastCalledWith({ talk: 'busy' })
    void talk.tell('busy-alive')
    void talk.tell('busy-alive')
    const [[first], [second]] = setAttributes.mock.calls.slice(-2) as unknown as [[{ talk: string; talkBeat: string }], [{ talk: string; talkBeat: string }]]
    expect([first.talk, second.talk]).toEqual(['busy-alive', 'busy-alive'])
    expect(first.talkBeat).not.toBe(second.talkBeat)
    void talk.tell(null)
    expect(setAttributes).toHaveBeenLastCalledWith({ talk: '' })
  })

  const watches = (identity: string) => remoteParticipants.set(identity, { identity, trackPublications: new Map() })

  it('takes a voice that came before the connection that phone watches on, once', async () => {
    const publication = await publish('mom:talk')
    expect(speaker.begin).not.toHaveBeenCalled()
    watches('dad:video')
    handlers.get('joined')!()
    expect(speaker.begin).not.toHaveBeenCalled()
    watches('mom:video')
    handlers.get('joined')!()
    await vi.waitFor(() => expect(publication.setSubscribed).toHaveBeenCalledWith(true))
    handlers.get('joined')!()
    expect(speaker.begin).toHaveBeenCalledOnce()
  })

  it('never takes one later that it has refused', async () => {
    watches('mom:video')
    watches('dad:video')
    const mine = await publish('mom:talk')
    const other = await publish('dad:talk', 'T2')
    handlers.get('unpublished')!(mine)
    handlers.get('joined')!()
    await Promise.resolve()
    expect(other.setSubscribed).not.toHaveBeenCalledWith(true)
    expect(speaker.begin).toHaveBeenCalledTimes(2)
  })

  it('plays no sound but that of the phone that talks', async () => {
    watches('mom:video')
    await publish('mom:talk')
    const other = { trackSid: 'T9', setSubscribed: vi.fn() }
    handlers.get('subscribed')!({ mediaStreamTrack: {} }, other)
    expect(speaker.play).not.toHaveBeenCalled()
    expect(other.setSubscribed).toHaveBeenCalledWith(false)
    handlers.get('unsubscribed')!({}, other)
    expect(turn).not.toBeNull()
  })

  it('ends with the room', async () => {
    watches('mom:video')
    await publish('mom:talk')
    handlers.get('closed')!()
    expect(turn).toBeNull()
  })
})
