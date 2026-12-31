import type { Room, RoomEvent } from 'livekit-client'
import { createDirectTalk, type DirectTalk, type TalkingPhone } from '../utils/talk/directTalk'
import { followRoomTalk, type RoomTalk } from '../utils/talk/roomTalk'
import { createTalkSpeaker, type TalkSpeaker } from '../utils/talk/talkSpeaker'
import type { TalkRequest } from '../utils/talk/talkMessages'

/**
 * A parent's voice on the nursery iPad, for useMonitorPublisher, which owns the
 * microphone. Nothing here exists until our server says that parents of this
 * family may talk, and it only ever lasts as long as a phone watches.
 */
export const useRoomSpeaker = (options: {
  muffle: (hiss: MediaStreamTrack | null) => Promise<void>
  ownSound: () => void
}) => {
  let speaker: TalkSpeaker | null = null
  let direct: DirectTalk | null = null
  let inRoom: { room: Room; talk: RoomTalk } | null = null
  const tellRoom = (): void => {
    if (inRoom?.room.state === 'connected') inRoom.talk.tell(speaker?.isBusy() ?? false)
  }
  const allow = (): void => speaker?.allow()

  const off = (): void => {
    if (!speaker) return
    document.removeEventListener('click', allow, true)
    const closing = speaker
    speaker = direct = inRoom = null
    closing.close()
  }
  /** What our server's latest answer says. */
  const permit = (on: boolean): void => {
    if (!on) return off()
    if (speaker) return
    speaker = createTalkSpeaker({ muffle: options.muffle, ownSound: options.ownSound, busy: tellRoom })
    direct = createDirectTalk(speaker)
    // Any touch, for the light say, lets the browser play a voice later on.
    document.addEventListener('click', allow, true)
  }

  return {
    permit,
    off,
    /** Call it before the room is joined. */
    follow: (room: Room, events: typeof RoomEvent): void => { inRoom = speaker ? { room, talk: followRoomTalk(room, events, speaker) } : null },
    joined: tellRoom,
    /** For phones on the home Wi-Fi. */
    direct: {
      /** Null: parents can't talk here. */
      busy: (): boolean | null => speaker?.isBusy() ?? null,
      hear: (phone: TalkingPhone, message: TalkRequest): void => direct?.hear(phone, message),
      gone: (session: string): void => direct?.gone(session)
    }
  }
}
export type DirectSpeaker = ReturnType<typeof useRoomSpeaker>['direct']
