import { createListenContext, setPlaybackAudioSession } from './listenBoost'
import { createSoundHold } from './soundHold'

// One Web Audio context for every room being heard. A tap unlocks sound for a
// whole context, so a room opened later needs no second tap, and one room
// closing can't take the audio session away from another that is still playing.

let context: AudioContext | null = null
const LOOK_AT_LEAST_MS = 800
/** Not looked at for longer: the page may have been asleep, clock and all. */
const LOOK_AT_MOST_MS = 5_000
/** Its clock moved at least this much of the time between two looks: it plays. */
const MOVES = 0.5
let looked = { at: 0, clock: 0 }
let stuck = false
/** It has played, and then didn't: only a clock that moves says it does again. */
let doubted = false
let played = false

/**
 * Whether anything given to the shared context comes out of the speaker. A
 * phone can leave one "running" with its clock standing still after a call or
 * a lock, and then nothing does.
 */
export const listenContextPlays = (): boolean => {
  if (!context || context.state !== 'running') {
    looked = { at: 0, clock: 0 }
    stuck = false
    doubted ||= played
    return false
  }
  const at = performance.now()
  if (!looked.at || at - looked.at > LOOK_AT_MOST_MS) looked = { at, clock: context.currentTime }
  else if (at - looked.at >= LOOK_AT_LEAST_MS) {
    const moved = context.currentTime - looked.clock
    stuck = moved <= 0
    if (stuck) doubted = true
    // Restarted, a clock can jump once and then stand still again.
    else if (moved * 1_000 >= (at - looked.at) * MOVES) doubted = false
    looked = { at, clock: context.currentTime }
  }
  const plays = !stuck && !doubted
  played ||= plays
  return plays
}
/**
 * The same, but believes a context that was just started before its clock has
 * been seen to move: for a ring, which must not wait for that.
 */
export const listenContextRuns = (): boolean => {
  listenContextPlays()
  return context?.state === 'running' && !stuck
}
const forget = (): void => {
  looked = { at: 0, clock: 0 }
  stuck = doubted = played = false
}

let restarting: Promise<void> | null = null
/** Call it from a tap where one may be needed: it asks before anything is awaited. */
export const resumeListenContext = (): Promise<void> => {
  if (!context) return Promise.resolve()
  const own = context
  if (!stuck) return own.resume().catch(() => undefined)
  // It says it is running, so resume() alone would do nothing.
  restarting ??= (async () => {
    await Promise.race([own.suspend().catch(() => undefined), new Promise(resolve => setTimeout(resolve, 500))])
    await own.resume().catch(() => undefined)
  })().finally(() => { restarting = null })
  return restarting
}
/** Everyone keeping it open, with what to call when it starts, stops or is interrupted. */
const holders = new Map<object, (() => void) | null>()

const tellHolders = (): void => { for (const changed of Array.from(holders.values())) changed?.() }

/** One for the page: whatever takes the sound takes every room's. */
const keeper = createSoundHold({
  plays: listenContextPlays,
  // WebKit's own state, which the types don't know.
  taken: () => (context?.state as string | undefined) === 'interrupted',
  ask: resumeListenContext,
  changed: tellHolders
})
export const listenHold = keeper.hold

const syncHandler = (): void => {
  if (!context) return
  const listening = Array.from(holders.values()).some(Boolean)
  context.onstatechange = listening ? () => { keeper.look(); tellHolders() } : null
  if (listening) keeper.start()
}
/** The page is seen again. */
export const lookAtListenContext = (): void => {
  keeper.seen()
  keeper.look()
}

/** The shared context, kept open for `holder` until it lets go. Null where Web Audio can't be used. */
export const holdListenContext = (holder: object, changed: () => void): AudioContext | null => {
  if (!context) {
    context = createListenContext()
    forget()
  }
  if (!context) return null
  holders.set(holder, changed)
  syncHandler()
  return context
}

/** Whether this browser gave a context, playing or not. */
export const hasListenContext = (): boolean => context !== null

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
    keeper.stop()
  }
  setPlaybackAudioSession(false)
}
