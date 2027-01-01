import { createBoostChain } from '../listenBoost'
import type { Arrived } from '../direct/soundPath'
import { TALK_LIMIT_MS, TALK_PAUSE_MS, type RoomTalkState, type TalkAnswer, type TalkRefusal } from './talkMessages'

// Plays a parent's voice on the nursery iPad, one parent at a time.
//
// The iPad's microphone has no echo cancellation (it would take away the quiet
// sounds a monitor is for), so it would send the voice straight back, to that
// phone and to every other. While somebody talks, phones are sent a faint hiss in
// its place. Not silence: phones take that for a broken microphone, and warn. So
// the hiss is only ever sent in place of a microphone that was just found to work;
// otherwise it is silence, or it would tell phones that a dead one is alive.

/** The voice still sounds in the room for a moment after it stops. */
export const TAIL_MS = 400
const LOOK_MS = 250
const SAY_MS = 1_000
/** How long the browser may take to start sound. Without permission it never does. */
const START_MS = 1_000
/** No voice for this long: it isn't heard. */
const STALE_MS = 1_000
/** And for this long: the phone is gone. Also how long it may take to connect. */
export const GONE_MS = 6_000
/** The microphone back for less than this hasn't let anybody hear the room: letting go for a moment doesn't start the limit over. */
const HEARD_MS = 2_000
/** Giving it back takes moments. If it never ends, phones are told that it did. */
const BACK_MS = 2_000
/** About -70 dBFS: more than a dead microphone, far less than a room somebody is in. */
const HISS = 4e-4

export interface Turn {
  id: string
  say: (message: TalkAnswer) => void
  /** It ended, whoever ended it. */
  over: () => void
}

export interface TalkSpeaker {
  /** Whether this turn may be played now. If not, the phone has been told why. */
  begin(turn: Turn): Promise<boolean>
  play(id: string, track: MediaStreamTrack, arrived: () => Promise<Arrived | null>): void
  end(id: string): void
  isBusy(): boolean
  state(): RoomTalkState
  /** From any tap on the iPad: from then on the browser lets it play. */
  allow(): void
  close(): void
}

export const createTalkSpeaker = (options: {
  /** Phones are sent this in place of the microphone; null: the microphone again. */
  muffle: (instead: MediaStreamTrack | null) => Promise<void>
  /** Whether the microphone that phones are sent gives anything now. False if that can't be told. */
  alive: () => Promise<boolean>
  changed: (state: RoomTalkState) => void
  /** The iPad's own sound starts or stops, which is no news about the room. */
  ownSound: () => void
  openContext?: () => AudioContext | null
}): TalkSpeaker => {
  const openContext = options.openContext ?? ((): AudioContext | null => typeof AudioContext === 'undefined' ? null : new AudioContext())
  let context: AudioContext | null = null
  const standIns: { hiss?: MediaStreamTrack; silence?: MediaStreamTrack } = {}
  /** Which of them was sent last. */
  let standIn: 'hiss' | 'silence' = 'silence'
  let now: { turn: Turn; lastArrival: number; packets: number; heard: boolean; saidAt: number; arrived: (() => Promise<Arrived | null>) | null; stop: () => void } | null = null
  let timer: ReturnType<typeof setInterval> | null = null
  let tail: ReturnType<typeof setTimeout> | null = null
  let muffled = false
  let closed = false
  /** Times the microphone is being given back just now. */
  let returning = 0
  let backAt = -Infinity
  /** Since when nobody could hear the room, short gaps included. */
  let unheardFrom = -Infinity
  let pauseUntil = -Infinity
  let pauseTimer: ReturnType<typeof setTimeout> | undefined

  const state = (): RoomTalkState => now || muffled || returning ? 'busy' : performance.now() < pauseUntil ? 'pause' : 'ready'
  let told: RoomTalkState = 'ready'
  const tell = (): void => {
    if (closed || told === state()) return
    told = state()
    options.changed(told)
  }

  const plays = (): boolean => context?.state === 'running'
  const start = async (): Promise<boolean> => {
    try {
      context ??= openContext()
      if (!context) return false
      if (plays()) return true
      // Without permission it may never answer.
      await Promise.race([context.resume().catch(() => undefined), new Promise(resolve => setTimeout(resolve, START_MS))])
      return plays()
    } catch {
      return false
    }
  }
  const rest = (): void => { if (!now && !tail) void context?.suspend().catch(() => undefined) }

  const makeStandIn = (own: AudioContext, level: number): MediaStreamTrack => {
    const samples = own.createBuffer(1, own.sampleRate, own.sampleRate)
    const data = samples.getChannelData(0)
    for (let index = 0; index < data.length; index++) data[index] = (Math.random() * 2 - 1) * level
    const source = own.createBufferSource()
    source.buffer = samples
    source.loop = true
    const out = own.createMediaStreamDestination()
    source.connect(out)
    source.start()
    return out.stream.getAudioTracks()[0]!
  }

  const unmuffle = (): void => {
    if (tail) clearTimeout(tail)
    tail = null
    if (muffled) {
      muffled = false
      options.ownSound()
      returning++
      let limit: ReturnType<typeof setTimeout> | undefined
      void Promise.race([options.muffle(null).catch(() => undefined), new Promise<void>(resolve => { limit = setTimeout(resolve, BACK_MS) })]).then(() => {
        clearTimeout(limit)
        returning--
        backAt = performance.now()
        if (pauseUntil === Infinity) {
          pauseUntil = backAt + TALK_PAUSE_MS
          pauseTimer = setTimeout(() => { pauseUntil = -Infinity; tell() }, TALK_PAUSE_MS)
        }
        tell()
      })
    }
    rest()
    tell()
  }

  const say = (heard: boolean): void => {
    if (!now) return
    now.heard = heard
    now.saidAt = performance.now()
    now.turn.say({ type: 'talk-heard', id: now.turn.id, heard })
  }
  const finish = (): void => {
    if (!now) return
    const ending = now
    ending.stop()
    if (timer) clearInterval(timer)
    timer = null
    say(false)
    now = null
    ending.turn.over()
    if (muffled && !closed) tail = setTimeout(unmuffle, TAIL_MS)
    else unmuffle()
  }

  const look = async (): Promise<void> => {
    const looked = now
    if (!looked) return
    // A browser may take long to say, or never do. The clock must not wait for it.
    const got = await Promise.race([
      looked.arrived?.().catch(() => null) ?? null,
      new Promise<null>(resolve => setTimeout(() => resolve(null), LOOK_MS))
    ])
    if (now !== looked) return
    const at = performance.now()
    if (got && got.packets > looked.packets) {
      looked.packets = got.packets
      looked.lastArrival = at
    }
    // A call or Siri took the sound: then nothing replaces the microphone either.
    if (!plays() || at - looked.lastArrival > GONE_MS) return finish()
    if (at - unheardFrom > TALK_LIMIT_MS) {
      // Counts from when the microphone is back.
      pauseUntil = Infinity
      looked.turn.say({ type: 'talk-refused', id: looked.turn.id, why: 'pause' })
      return finish()
    }
    const heard = looked.packets > 0 && at - looked.lastArrival < STALE_MS
    if (heard !== looked.heard || at - looked.saidAt >= SAY_MS) say(heard)
  }

  return {
    begin: async turn => {
      const no = (why: TalkRefusal): false => {
        turn.say({ type: 'talk-refused', id: turn.id, why })
        return false
      }
      if (closed) return no('failed')
      if (now) return no('busy')
      const at = performance.now()
      if (at < pauseUntil) return no('pause')
      if (!muffled && !returning && at - backAt >= HEARD_MS) unheardFrom = at
      const mine = now = { turn, lastArrival: at, packets: 0, heard: false, saidAt: at, arrived: null, stop: () => undefined }
      if (tail) clearTimeout(tail)
      tail = null
      // First of all: from here on phones learn nothing about the room from what arrives.
      tell()
      const refuse = (why: 'tap' | 'failed'): false => {
        if (now === mine) {
          turn.say({ type: 'talk-refused', id: turn.id, why })
          finish()
        }
        return false
      }
      const [started, alive] = await Promise.all([
        // Not asked while phones aren't sent the microphone yet: then the last answer counts.
        start(), muffled || returning ? standIn === 'hiss' : options.alive().catch(() => false)
      ])
      if (!started) return refuse('tap')
      if (now !== mine) return false
      try {
        // Before the first word can be heard here.
        standIn = alive ? 'hiss' : 'silence'
        if (!muffled) options.ownSound()
        muffled = true
        await options.muffle(standIns[standIn] ??= makeStandIn(context!, alive ? HISS : 0))
      } catch {
        return refuse('failed')
      }
      if (now !== mine) return false
      timer = setInterval(() => { void look() }, LOOK_MS)
      return true
    },
    play: (id, track, arrived) => {
      if (now?.turn.id !== id || !context) return
      now.stop()
      try {
        const stream = new MediaStream([track])
        // Chrome gives Web Audio the sound of a connection only while an element takes it too.
        const probe = new Audio()
        probe.muted = true
        probe.srcObject = stream
        void probe.play().catch(() => undefined)
        const source = context.createMediaStreamSource(stream)
        // Held under full scale: a shout into the phone must not frighten anybody.
        const chain = createBoostChain(context, 'normal', false)
        source.connect(chain.input)
        chain.output.connect(context.destination)
        now.stop = () => {
          probe.srcObject = null
          for (const node of [source, ...chain.nodes]) node.disconnect()
        }
        now.arrived = arrived
      } catch {
        now.turn.say({ type: 'talk-refused', id, why: 'failed' })
        finish()
      }
    },
    end: id => { if (now?.turn.id === id) finish() },
    isBusy: () => now !== null,
    state,
    allow: () => { if (!now && !closed) void start().then(rest) },
    close: () => {
      closed = true
      finish()
      unmuffle()
      clearTimeout(pauseTimer)
      for (const standIn of Object.values(standIns)) standIn.stop()
      void context?.close().catch(() => undefined)
      context = null
    }
  }
}
