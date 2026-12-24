import { createListenContext, setPlaybackAudioSession } from './listenBoost'

// One Web Audio context for every room being heard. A tap unlocks sound for a
// whole context, so a room opened later needs no second tap, and one room
// closing can't take the audio session away from another that is still playing.

let context: AudioContext | null = null
/** Everyone keeping it open, with what to call when it starts, stops or is interrupted. */
const holders = new Map<object, (() => void) | null>()

const syncHandler = (): void => {
  if (!context) return
  const listening = Array.from(holders.values()).some(Boolean)
  context.onstatechange = listening ? () => { for (const changed of Array.from(holders.values())) changed?.() } : null
}

/** The shared context, kept open for `holder` until it lets go. Null where Web Audio can't be used. */
export const holdListenContext = (holder: object, changed: () => void): AudioContext | null => {
  context ??= createListenContext()
  if (!context) return null
  holders.set(holder, changed)
  syncHandler()
  return context
}

/** Stops telling `holder` about changes, but keeps the context open for it. */
export const quietListenContext = (holder: object): void => {
  if (!holders.has(holder)) return
  holders.set(holder, null)
  syncHandler()
}

export const releaseListenContext = (holder: object): void => {
  holders.delete(holder)
  if (holders.size) return syncHandler()
  if (context) {
    context.onstatechange = null
    void context.close().catch(() => undefined)
    context = null
  }
  setPlaybackAudioSession(false)
}
