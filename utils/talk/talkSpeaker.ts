import { createBoostChain } from '../listenBoost'
import type { Arrived } from '../direct/soundPath'
import { createMicrophoneEar, type MicrophoneEar } from './microphoneEar'
import { TALK_LIMIT_MS, TALK_PAUSE_MS, type RoomTalkState, type TalkAnswer, type TalkRefusal } from './talkMessages'

// Plays a parent's voice on the nursery iPad, one parent at a time.
//
// The iPad's microphone has no echo cancellation (it would take away the quiet
// sounds a monitor is for), so it would send the voice straight back, to that
// phone and to every other. While somebody talks, phones are sent a faint hiss in
// its place. Not silence: phones take that for a broken microphone, and warn. So it
// hisses only while the iPad's own microphone is heard to work (microphoneEar.ts),
// and is silence otherwise. Phones are told the same in words ('busy-alive').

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
/** To hear that the microphone works takes a moment. One that doesn't by then counts as dead until it does. */
const LISTEN_MS = 500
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
  /** Phones are sent this in place of the microphone; null: the microphone again, and it ends only once that is so. */
  muffle: (instead: MediaStreamTrack | null) => Promise<void>
  microphone: () => MediaStreamTrack | null
  changed: (state: RoomTalkState) => void
  /** The iPad's own sound starts or stops, which is no news about the room. */
  ownSound: () => void
  openContext?: () => AudioContext | null
}): TalkSpeaker => {
  const openContext = options.openContext ?? ((): AudioContext | null => typeof AudioContext === 'undefined' ? null : new AudioContext())
  let context: AudioContext | null = null
  let standIn: { track: MediaStreamTrack; level: GainNode } | null = null
  let ear: MicrophoneEar | null = null
  /** The microphone was heard to work at the last look. */
  let alive = false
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

  const state = (): RoomTalkState => now || muffled || returning ? (alive ? 'busy-alive' : 'busy') : performance.now() < pauseUntil ? 'pause' : 'ready'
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
  const listen = (): void => {
    ear ??= createMicrophoneEar(context!, options.microphone)
    alive = ear.isAlive()
    if (standIn) standIn.level.gain.value = alive ? 1 : 0
    tell()
  }
  /** Until it is heard, or for as long as that may take. */
  const listenFirst = async (wanted: () => boolean): Promise<void> => {
    const until = performance.now() + LISTEN_MS
    for (listen(); !alive && wanted() && performance.now() < until; listen()) await new Promise(resolve => setTimeout(resolve, 50))
  }
  const rest = (): void => { if (!now && !tail) void context?.suspend().catch(() => undefined) }

  const makeStandIn = (own: AudioContext): { track: MediaStreamTrack; level: GainNode } => {
    const samples = own.createBuffer(1, own.sampleRate, own.sampleRate)
    const data = samples.getChannelData(0)
    for (let index = 0; index < data.length; index++) data[index] = (Math.random() * 2 - 1) * HISS
    const source = own.createBufferSource()
    source.buffer = samples
    source.loop = true
    const out = own.createMediaStreamDestination()
    const level = own.createGain()
    level.gain.value = alive ? 1 : 0
    source.connect(level)
    level.connect(out)
    source.start()
    return { track: out.stream.getAudioTracks()[0]!, level }
  }

  const unmuffle = (): void => {
    if (tail) clearTimeout(tail)
    tail = null
    ear?.close()
    if (muffled) {
      muffled = false
      options.ownSound()
      returning++
      // Nobody listens to the microphone any more: this is good for a moment only.
      const stale = setTimeout(() => {
        if (now || muffled || !returning) return
        alive = false
        tell()
      }, STALE_MS)
      void options.muffle(null).catch(() => undefined).then(() => {
        clearTimeout(stale)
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
    listen()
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
      if (!muffled) alive = false
      tell()
      const refuse = (why: 'tap' | 'failed'): false => {
        if (now === mine) {
          turn.say({ type: 'talk-refused', id: turn.id, why })
          finish()
        }
        return false
      }
      if (!await start()) return refuse('tap')
      if (now !== mine) return false
      await listenFirst(() => now === mine)
      if (now !== mine) return false
      // The clock doesn't wait for the browser to take the microphone away.
      timer = setInterval(() => { void look() }, LOOK_MS)
      try {
        // Before the first word can be heard here.
        standIn ??= makeStandIn(context!)
        if (!muffled) options.ownSound()
        muffled = true
        await options.muffle(standIn.track)
      } catch {
        return refuse('failed')
      }
      return now === mine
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
      standIn?.track.stop()
      void context?.close().catch(() => undefined)
      context = null
    }
  }
}
