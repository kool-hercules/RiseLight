import type { RemoteParticipant, RemoteTrack, RemoteTrackPublication, Room, RoomEvent as Events } from 'livekit-client'
import { deviceIdFromIdentity, mediaIdentity, talkingDevice } from '../monitorIdentity'
import type { Arrived } from '../direct/soundPath'
import { encodeTalk, TALK_ATTRIBUTE, TALK_BEAT_ATTRIBUTE, TALK_TOPIC, type RoomTalkState, type TalkAnswer } from './talkMessages'
import type { TalkSpeaker } from './talkSpeaker'

// The iPad's side of a parent's voice through LiveKit. A phone talks by
// publishing its microphone on a connection made for that (media-token.ts), and
// this takes it only from a phone that watches the room on another one.

/** Goes on over every room this page is ever in, and from page to page: phones only look whether it is another one. */
let beat = Date.now()

export const followRoomTalk = (room: Room, RoomEvent: typeof Events, speaker: TalkSpeaker) => {
  let current: { id: string; device: string; publication: RemoteTrackPublication } | null = null
  /** Every one that was taken or refused: none is taken later, when nobody expects it any more. */
  const answered = new Set<string>()

  const watches = (device: string): boolean => [...room.remoteParticipants.keys()]
    .some(identity => talkingDevice(identity) === null && deviceIdFromIdentity(identity) === device)
  const say = (device: string, message: TalkAnswer): void => {
    // To the connection it watches on: the one it talks on receives nothing.
    void room.localParticipant.publishData(encodeTalk(message), {
      reliable: true, topic: TALK_TOPIC, destinationIdentities: [mediaIdentity(device, 'video')]
    }).catch(() => undefined)
  }

  const published = async (publication: RemoteTrackPublication, participant: RemoteParticipant): Promise<void> => {
    const device = talkingDevice(participant.identity)
    const id = publication.trackSid
    if (!device || publication.kind !== 'audio' || !watches(device) || answered.has(id)) return
    answered.add(id)
    if (current?.device === device) speaker.end(current.id)
    if (!speaker.isBusy()) current = { id, device, publication }
    const began = await speaker.begin({
      id,
      say: message => say(device, message),
      over: () => {
        if (current?.id === id) current = null
        publication.setSubscribed(false)
      }
    })
    if (current?.id !== id) return
    if (began) publication.setSubscribed(true)
    else current = null
  }
  // The connection a phone watches on can be seen here later than its voice, as can this iPad itself.
  const lookAgain = (): void => {
    for (const [identity, participant] of room.remoteParticipants) {
      if (talkingDevice(identity) === null) continue
      for (const publication of participant.trackPublications.values()) void published(publication, participant)
    }
  }
  const ended = (id: string): void => { if (current?.id === id) speaker.end(id) }

  room.on(RoomEvent.TrackPublished, (publication, participant) => { void published(publication, participant) })
  room.on(RoomEvent.TrackUnpublished, publication => ended(publication.trackSid))
  room.on(RoomEvent.TrackUnsubscribed, (_track, publication) => ended(publication.trackSid))
  room.on(RoomEvent.TrackSubscribed, (track: RemoteTrack, publication) => {
    if (current?.id !== publication.trackSid) return publication.setSubscribed(false)
    speaker.play(publication.trackSid, track.mediaStreamTrack, async (): Promise<Arrived | null> => {
      const stats = await (track as { getReceiverStats?: () => Promise<{ bytesReceived?: number } | undefined> }).getReceiverStats?.()
      return stats ? { packets: stats.bytesReceived ?? 0, samples: null } : null
    })
  })
  room.on(RoomEvent.ParticipantConnected, lookAgain)
  room.on(RoomEvent.ParticipantDisconnected, () => { if (current && !watches(current.device)) speaker.end(current.id) })
  room.on(RoomEvent.Disconnected, () => { if (current) speaker.end(current.id) })

  return {
    /** Phones offer to talk only once this is here, and know when somebody else does. */
    /** Null takes it away. Throws if phones may not have been told. */
    tell: (state: RoomTalkState | null): Promise<void> => room.localParticipant.setAttributes({
      [TALK_ATTRIBUTE]: state ?? '', ...(state === 'busy-alive' && { [TALK_BEAT_ATTRIBUTE]: String(++beat) })
    }),
    lookAgain
  }
}
export type RoomTalk = ReturnType<typeof followRoomTalk>
