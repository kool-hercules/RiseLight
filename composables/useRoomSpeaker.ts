import type { Room, RoomEvent } from 'livekit-client'
import { createDirectTalk, type DirectTalk, type TalkingPhone } from '../utils/talk/directTalk'
import { followRoomTalk, type RoomTalk } from '../utils/talk/roomTalk'
import { createTalkSpeaker, type TalkSpeaker } from '../utils/talk/talkSpeaker'
import { untilSharedMoment } from '../utils/sharedMinute'
import { TALK_BEAT_MS, type RoomTalkState, type TalkRequest } from '../utils/talk/talkMessages'

/**
 * Our server is asked every hour whether parents may still talk, at the moment every iPad asks it (sharedMinute.ts).
 * This much later, as the answer to who may watch says it too (utils/direct/nursery.ts): then it isn't asked twice.
 */
const AFTER_WATCHERS_MS = 5_000
/** Something hints at a change, but it was asked just now. */
const ASKED_LATELY_MS = 60_000
/** Our server can't be reached. */
const ASK_AGAIN_MS = 5 * 60_000
const TELL_AGAIN_MS = 1_000

/**
 * A parent's voice on the nursery iPad, for useMonitorPublisher, which owns the
 * microphone. Nothing here exists until our server says that parents of this
 * family may talk, and it only ever lasts as long as a phone watches.
 */
export const useRoomSpeaker = (options: {
  muffle: (instead: MediaStreamTrack | null) => Promise<void>
  /** The iPad's own, whatever phones are sent just now. */
  microphone: () => MediaStreamTrack | null
  ownSound: () => void
  /** Phones on the home Wi-Fi are to be told that `direct.state()` is another one. */
  changed: () => void
  /** Asks our server whether parents may still talk. */
  ask: () => Promise<boolean>
}) => {
  let speaker: TalkSpeaker | null = null
  let direct: DirectTalk | null = null
  let inRoom: { room: Room; talk: RoomTalk } | null = null
  let askTimer: ReturnType<typeof setTimeout> | undefined
  let heardAt = -Infinity
  let tellTimer: ReturnType<typeof setTimeout> | undefined

  const tellRoom = (): void => {
    clearTimeout(tellTimer)
    const telling = inRoom
    if (telling?.room.state !== 'connected') return
    const state = speaker?.state() ?? null
    const again = (ms: number): void => {
      if (inRoom !== telling || (speaker?.state() ?? null) !== state) return
      clearTimeout(tellTimer)
      tellTimer = setTimeout(tellRoom, ms)
    }
    // That its microphone works is believed only while it is said. Of anything else
    // that wasn't told, phones would go on taking the room for one they can't hear.
    telling.talk.tell(state).then(() => { if (state === 'busy-alive') again(TALK_BEAT_MS) }, () => again(TELL_AGAIN_MS))
  }
  const allow = (): void => speaker?.allow()

  const off = (): void => {
    clearTimeout(askTimer)
    if (!speaker) return
    document.removeEventListener('click', allow, true)
    const closing = speaker
    speaker = direct = null
    closing.close()
    tellRoom()
  }
  const ask = async (): Promise<void> => {
    const asked = speaker
    if (!asked) return
    clearTimeout(askTimer)
    heardAt = performance.now()
    try {
      const on = await options.ask()
      if (speaker === asked) stillOn(on)
    } catch (cause) {
      if (speaker !== asked) return
      // This iPad itself was removed, or its nursery was.
      if ([401, 403, 404, 410].includes((cause as { status?: number } | null)?.status ?? 0)) return off()
      clearTimeout(askTimer)
      askTimer = setTimeout(() => { void ask() }, ASK_AGAIN_MS)
    }
  }
  /** Our server's word between two connections. It only ever ends it: receiving a voice takes a new token. */
  const stillOn = (on: boolean): void => {
    if (!speaker) return
    if (!on) return off()
    heardAt = performance.now()
    clearTimeout(askTimer)
    askTimer = setTimeout(() => { void ask() }, untilSharedMoment() + AFTER_WATCHERS_MS)
  }
  /** What our server says with a new connection. */
  const permit = (on: boolean): void => {
    if (!on) return off()
    if (!speaker) {
      speaker = createTalkSpeaker({
        muffle: options.muffle, microphone: options.microphone, ownSound: options.ownSound, changed: () => { tellRoom(); options.changed() }
      })
      direct = createDirectTalk(speaker)
      // Any touch, for the light say, lets the browser play a voice later on.
      document.addEventListener('click', allow, true)
    }
    stillOn(true)
  }

  return {
    permit,
    stillOn,
    /** Something hints at a change of who may do what. */
    recheck: (): void => { if (performance.now() - heardAt > ASKED_LATELY_MS) void ask() },
    off,
    /** Call it before the room is joined. */
    follow: (room: Room, events: typeof RoomEvent): void => { inRoom = speaker ? { room, talk: followRoomTalk(room, events, speaker) } : null },
    /** The room was joined, the first time or again. */
    joined: (): void => {
      tellRoom()
      inRoom?.talk.lookAgain()
    },
    /** For phones on the home Wi-Fi. */
    direct: {
      /** Null: parents can't talk here. */
      state: (): RoomTalkState | null => speaker?.state() ?? null,
      hear: (phone: TalkingPhone, message: TalkRequest): void => direct?.hear(phone, message),
      gone: (session: string): void => direct?.gone(session)
    }
  }
}
export type DirectSpeaker = ReturnType<typeof useRoomSpeaker>['direct']
