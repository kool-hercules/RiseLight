import type { RoomTalkState, TalkAnswer, TalkRequest } from './talkMessages'

/** How a phone reaches the iPad of the room it watches, to talk to it. Gone with the path it belongs to. */
export interface TalkLine {
  path: 'direct' | 'livekit'
  /** What the iPad last said. Null: that it can play a parent's voice, it hasn't said. */
  iPad(): RoomTalkState | null
  listen(heard: (message: TalkAnswer) => void): () => void
  /** Direct only. False if it can't be sent now. */
  say?(message: TalkRequest): boolean
  /** LiveKit only: the iPad's identity, the only one that may hear this phone. */
  nursery?(): string | null
}

/** Those who listen, for as long as the path lasts. */
export const createTalkEars = () => {
  const ears = new Set<(message: TalkAnswer) => void>()
  return {
    listen: (heard: (message: TalkAnswer) => void): (() => void) => {
      ears.add(heard)
      return () => { ears.delete(heard) }
    },
    tell: (message: TalkAnswer): void => { for (const heard of [...ears]) heard(message) }
  }
}
