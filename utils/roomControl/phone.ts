import { computed, ref, shallowRef } from 'vue'
import { newUuid } from '../uuid'
import { LOWEST_LEVEL, MOST_AT_ONCE, readRoom, type Changes, type Part, type PhoneSays, type Refusal, type RoomNow } from './messages'

// The phone's side: it shows only what the iPad has said, and asks for one
// change at a time. Whatever the iPad doesn't confirm hasn't happened.

export const ANSWER_LIMIT_MS = 6_000
/** A camera that won't open is given up on after a while, and then the other has to come back. */
export const CAMERA_LIMIT_MS = 45_000
const ASK_EVERY_MS = 15_000
const ASK_AGAIN_MS = 3_000
/** So many questions without a word: its page is from before this. */
const ASKS_UNANSWERED = 4
/** What it said this long ago may no longer be so. */
const STALE_MS = 25_000

/** 'none': nothing to show. 'waiting': not known yet, or no longer. 'old': its page doesn't know this. */
export type RemoteState = 'none' | 'waiting' | 'ready' | 'old' | 'unsure'
export type Problem = Refusal | 'no-answer' | 'lost'

/** The brightness or the volume in a change, or how it is now: what goes by steps. */
const amountIn = (part: Part, set: Changes[Part]): number | undefined =>
  part === 'light' ? (set as Changes['light']).level : part === 'sound' ? (set as Changes['sound']).volume : undefined
const amountNow = (part: Part, room: RoomNow | null): number | null => (part === 'light' ? room?.light.level : part === 'sound' ? room?.sound?.volume : null) ?? null

export const createRoomRemote = (options: { say: (message: PhoneSays) => boolean; now?: () => number }) => {
  const now = options.now ?? (() => performance.now())
  const room = shallowRef<RoomNow | null>(null)
  const state = ref<RemoteState>('none')
  const problem = shallowRef<{ part: Part; why: Problem } | null>(null)
  /** Asked for, and not confirmed. */
  const pending = shallowRef<{ id: string; part: Part; set: Changes[Part]; at: number } | null>(null)
  /** What the parent has asked for since. Only the latest counts. */
  const wanted = shallowRef<Partial<Changes>>({})
  const want = (part: Part, set: Changes[Part] | undefined): void => { wanted.value = { ...wanted.value, [part]: set } }
  const wantedPart = (): Part | undefined => (['light', 'sound', 'camera'] as const).find(part => wanted.value[part])
  let allowed = false
  let connected = false
  let heardAt = -Infinity
  let askedAt = -Infinity
  let unsent = false
  let unanswered = 0

  const drop = (why: Problem | null): void => {
    const part = pending.value?.part ?? wantedPart()
    if (why && part) problem.value = { part, why }
    pending.value = null
    wanted.value = {}
  }

  const ask = (): void => {
    askedAt = now()
    // Not there yet, for example still on its way: that says nothing about its page.
    unsent = !options.say({ type: 'control', ask: 'state' })
    if (!unsent) unanswered++
  }

  const sendNext = (): void => {
    const part = wantedPart()
    const next = part && wanted.value[part]
    if (!next || pending.value || !room.value) return
    const { epoch } = room.value
    const rev = room.value[part]?.rev
    if (rev === undefined) return drop('not-now')
    let set: Changes[Part] = next
    const amount = amountIn(part, next)
    if (amount !== undefined) {
      const from = amountNow(part, room.value)
      if (from === null) return drop('not-now')
      if (from === amount) {
        want(part, undefined)
        return sendNext()
      }
      const to = from + Math.max(-MOST_AT_ONCE, Math.min(MOST_AT_ONCE, amount - from))
      set = part === 'light' ? { level: to } : { volume: to }
    }
    if (amountIn(part, set) === amount) want(part, undefined)
    const id = newUuid()
    pending.value = { id, part, set, at: now() }
    if (!options.say({ type: 'control', id, epoch, rev, part, set })) {
      drop('lost')
      state.value = 'waiting'
    }
  }

  const heard = (message: unknown): void => {
    const said = readRoom(message)
    if (!said || !allowed) return
    unanswered = 0
    if ('refused' in said) {
      room.value = null
      drop(said.refused)
      state.value = said.refused === 'unsure' ? 'unsure' : 'none'
      return
    }
    // On its way since before something this phone knows already.
    const late = room.value?.epoch === said.now.epoch && said.now.seq < room.value.seq
    if (!late) {
      room.value = said.now
      heardAt = now()
      state.value = 'ready'
    }
    if (!said.answer || said.answer.id !== pending.value?.id) return
    const { part } = pending.value
    pending.value = null
    if (said.answer.refused) {
      problem.value = { part, why: said.answer.refused }
      want(part, undefined)
    }
    sendNext()
  }

  /** Once a second. */
  const look = (): void => {
    if (!allowed || !connected) return
    if (pending.value && now() - pending.value.at > (pending.value.part === 'camera' ? CAMERA_LIMIT_MS : ANSWER_LIMIT_MS)) {
      drop('no-answer')
      state.value = 'waiting'
      askedAt = -Infinity
    }
    if (state.value === 'ready' && now() - heardAt > STALE_MS) {
      state.value = 'waiting'
      drop('lost')
    }
    if (now() - askedAt >= (state.value === 'waiting' || unsent ? ASK_AGAIN_MS : ASK_EVERY_MS)) {
      if (state.value === 'waiting' && unanswered >= ASKS_UNANSWERED) state.value = 'old'
      ask()
    }
  }

  return {
    room, state, problem,
    /** What it is changing to, for "Changing…". */
    changing: computed<Partial<Changes>>(() => ({ ...(pending.value && { [pending.value.part]: pending.value.set }), ...Object.fromEntries(Object.entries(wanted.value).filter(([, set]) => set)) })),
    heard,
    look,
    /** Whether this phone may at all, and is connected to this room now. */
    use: (may: boolean, isConnected: boolean): void => {
      if (may === allowed && isConnected === connected) return
      allowed = may
      connected = isConnected
      unanswered = 0
      if (!may) {
        room.value = null
        drop(null)
        problem.value = null
        state.value = 'none'
        return
      }
      if (!connected) drop('lost')
      state.value = 'waiting'
      if (connected) ask()
    },
    /** The iPad tells its news the way it was last asked, and that way is gone. */
    moved: (): void => { if (allowed && connected) ask() },
    /** Another room, of which nothing is known. */
    forget: (): void => {
      room.value = null
      drop(null)
      problem.value = null
      unanswered = 0
      askedAt = -Infinity
      if (allowed) state.value = 'waiting'
    },
    change: <P extends Part>(part: P, set: Changes[P]): void => {
      if (state.value !== 'ready') return
      problem.value = null
      want(part, set)
      sendNext()
    },
    /** One step up or down from what is there, or from what was asked for a moment ago. */
    step: (part: Part, by: number): number | null => {
      const from = (wanted.value[part] && amountIn(part, wanted.value[part])) ?? (pending.value?.part === part ? amountIn(part, pending.value.set) : undefined) ?? amountNow(part, room.value)
      return from === null ? null : Math.min(100, Math.max(Math.min(LOWEST_LEVEL, from), from + by))
    }
  }
}
export type RoomRemote = ReturnType<typeof createRoomRemote>
