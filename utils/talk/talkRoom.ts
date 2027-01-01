import type { DeviceCredential } from '../../types/monitor'
import { getMediaToken } from '../monitorApi'

// A phone's own way into the LiveKit room to talk: a second connection that may
// send its microphone and receives nothing (media-token.ts). The one it watches on
// has no part in it, so nothing here can cost a parent the picture or the sound.

/** Kept this long after the last word: joining takes a second or two, and people talk in bits. */
const KEEP_MS = 30_000
const JOIN_LIMIT_MS = 10_000

interface Joined {
  /** `named`: what the iPad will call it. After a full reconnect LiveKit sends it again under another name. */
  send(track: MediaStreamTrack, named: (id: string) => void): Promise<void>
  /** Takes it back. The iPad hears of that at once, where a microphone that just stops says nothing. */
  hush(): void
  leave(): void
}

const join = async (credential: DeviceCredential, nurseryId: string, iPad: string, gone: () => void): Promise<Joined> => {
  const [{ Room, RoomEvent, Track }, media] = await Promise.all([import('livekit-client'), getMediaToken(credential, 'talk', nurseryId)])
  if (media.homeOnly || media.nursery?.id !== nurseryId) throw new Error('Not that room')
  const room = new Room()
  room.on(RoomEvent.Disconnected, gone)
  const limit = setTimeout(() => { void room.disconnect() }, JOIN_LIMIT_MS)
  try {
    await room.connect(media.wsUrl, media.token, { autoSubscribe: false })
    // Before anything is sent: other phones in the room take every sound for the room's.
    room.localParticipant.setTrackSubscriptionPermissions(false, [{ participantIdentity: iPad, allowAll: true }])
  } catch (cause) {
    void room.disconnect()
    throw cause
  } finally {
    clearTimeout(limit)
  }
  let wanted: { track: MediaStreamTrack; named: (id: string) => void } | null = null
  let publishing = 0
  const takeBack = (track: MediaStreamTrack): void => { void room.localParticipant.unpublishTrack(track).catch(() => undefined) }
  room.on(RoomEvent.LocalTrackPublished, publication => {
    const sent = publication.track?.mediaStreamTrack
    if (wanted && sent === wanted.track) wanted.named(publication.trackSid)
    // The parent let go while it was being sent again.
    else if (sent && !publishing) takeBack(sent)
  })
  return {
    send: async (track, named) => {
      const mine = wanted = { track, named }
      publishing++
      const { trackSid } = await room.localParticipant.publishTrack(track, { source: Track.Source.Microphone }).finally(() => { publishing-- })
      // The parent let go while it was being published.
      if (wanted !== mine) takeBack(track)
      else named(trackSid)
    },
    hush: () => {
      if (wanted) takeBack(wanted.track)
      wanted = null
    },
    leave: () => { void room.disconnect() }
  }
}

export const createTalkRoom = () => {
  let kept: { key: string; joined: Promise<Joined> } | null = null
  let timer: ReturnType<typeof setTimeout> | null = null
  const leave = (): void => {
    if (timer) clearTimeout(timer)
    timer = null
    const leaving = kept
    kept = null
    void leaving?.joined.then(joined => joined.leave(), () => undefined)
  }
  return {
    enter: (credential: DeviceCredential, nurseryId: string, iPad: string): Promise<Joined> => {
      if (timer) clearTimeout(timer)
      timer = null
      const key = `${credential.deviceId}/${nurseryId}/${iPad}`
      if (kept?.key === key) return kept.joined
      leave()
      const own: { key: string; joined: Promise<Joined> } = { key, joined: join(credential, nurseryId, iPad, () => { if (kept === own) leave() }) }
      kept = own
      own.joined.catch(() => { if (kept === own) kept = null })
      return own.joined
    },
    /** The parent let go: it is left in a while, unless they talk again. */
    rest: (): void => {
      if (timer) clearTimeout(timer)
      void kept?.joined.then(joined => joined.hush(), () => undefined)
      timer = kept ? setTimeout(leave, KEEP_MS) : null
    },
    leave
  }
}
export type TalkRoom = ReturnType<typeof createTalkRoom>
