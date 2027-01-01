import {
  DisconnectReason,
  RemoteAudioTrack,
  RemoteTrack,
  RemoteTrackPublication,
  RemoteVideoTrack,
  Room,
  RoomEvent,
  Track,
  VideoQuality
} from 'livekit-client'
import { inLimit, ROOM_LIMIT_MS } from './inLimit'
import { talkingDevice } from './monitorIdentity'
import { createTalkEars, type TalkLine } from './talk/talkLine'
import { decodeTalk, TALK_ATTRIBUTE, TALK_TOPIC } from './talk/talkMessages'
import { parseNurseryNews } from './nurseryNews'
import { CONTROL_TOPIC, decodeControl, encodeControl, roleOf, type PhoneSays } from './roomControl/messages'
import { CAPTURE_TOPIC, decodeCapture, type CaptureReport } from './nurseryStatus'

// Where one nursery's picture and sound come from. A viewer knows nothing else
// about how they arrive, so another way of carrying them only has to provide
// this. Each source is for one room and is used once: a reconnect opens a new one.

/** A picture or sound that has started arriving. */
export interface RoomTrack {
  readonly kind: 'audio' | 'video'
  readonly mediaStreamTrack: MediaStreamTrack
  attach(element: HTMLMediaElement): unknown
  detach(element?: HTMLMediaElement): unknown
}

export interface RoomSourceEvents {
  track(track: RoomTrack): void
  /** Also reported after leaving, so whatever is still attached is let go. */
  trackGone(track: RoomTrack): void
  reconnecting(): void
  reconnected(): void
  /** Ended for good, and not by leave(). */
  lost(): void
  /** Why it sends no picture or sound, repeated while that lasts. Null if it can't be read. */
  nurserySays(report: CaptureReport | null): void
  /** Some device left the room, perhaps the nursery's own. */
  someoneLeft(): void
  renamed(name: string): void
  /** The iPad's word about the room's light (utils/roomControl). */
  controlSays?(message: unknown): void
  /** Without a break, it goes another way now: the iPad knows this phone only by the way before. */
  moved?(): void
}

export interface RoomSource {
  join(): Promise<void>
  /** Nothing but trackGone is reported afterwards. */
  leave(): void
  /** Whether the picture is wanted (not while the page is hidden). */
  setPictureWanted(wanted: boolean): void
  /** Asks the iPad something about the room's light. False if it isn't there or this phone may not. */
  tell?(message: PhoneSays): boolean
  /** Bytes of encoded sound received so far; null while no sound track is there. */
  soundBytes(): Promise<number | null>
  /** The same for the picture, whether or not it is shown. */
  pictureBytes?(): Promise<number | null>
  /** How loud the iPad says its microphone is, 0 being a dead one; null if it doesn't say. */
  microphoneLevel?(): number | null
  /** The sound comes straight from the iPad now. */
  direct?(): boolean
  /** All the loudness the browser has played of it so far; null where it doesn't say. */
  soundEnergy?(): Promise<number | null>
  /** This device can't play what comes straight from the iPad: move to LiveKit for good, once its sound is here. False if that can't be. */
  leaveDirect?(): boolean
  /** How a parent talks to the room on the path in use. The same one for as long as that lasts; null while there is none. */
  talk?(): TalkLine | null
  /** It can after all: takes that back, as long as LiveKit hasn't taken over. */
  stayDirect?(): void
}

export interface LiveKitOptions {
  wsUrl: string
  token: string
  /** Something else plays the sound (native audio on iOS): never receive it here. */
  pictureOnly: boolean
  pictureWanted: () => boolean
  /** It is shown in a small window only (pictureWindow.ts). Looked at with each setPictureWanted(). */
  pictureSmall?: () => boolean
  /**
   * Picture pixels asked for per CSS pixel of the video element. LiveKit's own
   * choice (undefined) is 2 on phones, which is the full 720p even at half size.
   */
  pixelDensity?: number
}

export const createLiveKitSource = (options: LiveKitOptions, events: RoomSourceEvents): RoomSource => {
  const { pictureOnly, pixelDensity } = options
  // Adaptive: the server sends no larger a picture than the element shows.
  const room = new Room({ adaptiveStream: pixelDensity ? { pixelDensity } : true })
  let left = false
  let sound: RemoteAudioTrack | null = null
  let picture: RemoteVideoTrack | null = null
  // Late events from a room that has been left are ignored, or a track still
  // arriving from it would play over the room switched to.
  const own = <A extends unknown[]>(handler: (...args: A) => void) => (...args: A): void => {
    if (!left) handler(...args)
  }
  const publications = (): RemoteTrackPublication[] =>
    Array.from(room.remoteParticipants.values()).flatMap(participant =>
      Array.from(participant.trackPublications.values()) as RemoteTrackPublication[])

  const ears = createTalkEars()
  const nursery = () => Array.from(room.remoteParticipants.values()).find(participant => participant.attributes?.[TALK_ATTRIBUTE] && roleOf(participant) === 'monitor')
  const talkLine: TalkLine = {
    path: 'livekit',
    iPad: () => {
      const says = nursery()?.attributes[TALK_ATTRIBUTE]
      return says === 'ready' || says === 'busy' || says === 'busy-alive' || says === 'pause' ? says : null
    },
    listen: ears.listen,
    nursery: () => nursery()?.identity ?? null
  }

  // Picture only: joined without auto-subscribe, so the nursery's microphone
  // is never played twice (or echoed) by the web view.
  const subscribeToPicture = (publication: RemoteTrackPublication): void => {
    if (publication.kind === Track.Kind.Video && options.pictureWanted()) void publication.setSubscribed(true)
  }

  // The iPad sends LiveKit smaller copies as well, for two rooms on one screen. The middle one, 640x360,
  // is enough for a small window, and about a quarter of the data. LiveKit goes on with the one it has
  // until the other is here. Where the iPad sends only one, that one still comes.
  const reduced = new WeakSet<RemoteTrackPublication>()
  const fitPicture = (publication: RemoteTrackPublication): void => {
    const small = options.pictureSmall?.() === true
    if (small === reduced.has(publication)) return
    publication.setVideoQuality(small ? VideoQuality.MEDIUM : VideoQuality.HIGH)
    if (small) reduced.add(publication)
    else reduced.delete(publication)
  }

  if (pictureOnly) room.on(RoomEvent.TrackPublished, own(publication => subscribeToPicture(publication)))
  room.on(RoomEvent.TrackSubscribed, own((track: RemoteTrack, publication: RemoteTrackPublication, participant?: { identity?: string }) => {
    // Another parent talks to the room. It isn't the room's sound (talkRoom.ts keeps it from here as well).
    if (talkingDevice(participant?.identity ?? '')) {
      void publication.setSubscribed(false)
      return
    }
    if (track.kind === Track.Kind.Audio) {
      if (pictureOnly) {
        void publication.setSubscribed(false)
        return
      }
      sound = track as RemoteAudioTrack
    } else {
      picture = track as RemoteVideoTrack
      fitPicture(publication)
    }
    events.track(track as unknown as RoomTrack)
  }))
  room.on(RoomEvent.TrackUnsubscribed, track => {
    if (track === sound) sound = null
    if (track === picture) picture = null
    events.trackGone(track as unknown as RoomTrack)
  })
  room.on(RoomEvent.Reconnecting, own(events.reconnecting))
  room.on(RoomEvent.Reconnected, own(events.reconnected))
  room.on(RoomEvent.Disconnected, own(reason => {
    if (reason !== DisconnectReason.CLIENT_INITIATED) events.lost()
  }))
  // Phones may send data too, to the iPad (media-token.ts): what the room says comes from the iPad alone.
  room.on(RoomEvent.DataReceived, own((payload, participant, _kind, topic) => {
    const role = roleOf(participant)
    if (topic === CAPTURE_TOPIC && (role === null || role === 'monitor')) events.nurserySays(decodeCapture(payload))
    if (role !== 'monitor') return
    if (topic === CONTROL_TOPIC) events.controlSays?.(decodeControl(payload))
    const talk = topic === TALK_TOPIC ? decodeTalk(payload) : null
    if (talk) ears.tell(talk)
  }))
  room.on(RoomEvent.ParticipantDisconnected, own(() => events.someoneLeft()))
  room.on(RoomEvent.RoomMetadataChanged, own(metadata => {
    const news = parseNurseryNews(metadata)
    if (news) events.renamed(news.displayName)
  }))

  return {
    join: async () => {
      // LiveKit prepares a peer connection before it reaches the server, and
      // leaves it open if it never does. Each retry would add one, until the
      // browser allows no more.
      const { engine } = room
      await inLimit(room.connect(options.wsUrl, options.token, { autoSubscribe: !pictureOnly }), ROOM_LIMIT_MS, () => {
        // It could still get in by itself, next to the room that replaces it.
        left = true
        void room.disconnect()
      }).catch(cause => {
        void engine?.pcManager?.close().catch(() => undefined)
        throw cause
      })
      if (pictureOnly && !left) publications().forEach(subscribeToPicture)
    },
    leave: () => {
      left = true
      sound = picture = null
      void room.disconnect()
    },
    setPictureWanted: wanted => {
      for (const publication of publications()) {
        if (publication.kind !== Track.Kind.Video) continue
        void publication.setSubscribed(wanted)
        if (wanted) fitPicture(publication)
      }
    },
    talk: () => left || room.state !== 'connected' ? null : talkLine,
    tell: message => {
      const pads = [...room.remoteParticipants.values()].filter(participant => roleOf(participant) === 'monitor').map(({ identity }) => identity)
      if (left || !pads.length || room.state !== 'connected' || !room.localParticipant.permissions?.canPublishData) return false
      void room.localParticipant.publishData(encodeControl(message), { reliable: true, topic: CONTROL_TOPIC, destinationIdentities: pads }).catch(() => undefined)
      return true
    },
    soundBytes: async () => (await sound?.getReceiverStats())?.bytesReceived ?? null,
    pictureBytes: async () => (await picture?.getReceiverStats())?.bytesReceived ?? null
  }
}
