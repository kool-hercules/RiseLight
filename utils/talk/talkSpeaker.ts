import { createBoostChain } from '../listenBoost'
import type { Arrived } from '../direct/soundPath'
import { TALK_LIMIT_MS, type TalkAnswer } from './talkMessages'

// Plays a parent's voice on the nursery iPad, one parent at a time.
//
// The iPad's microphone has no echo cancellation (it would take away the quiet
// sounds a monitor is for), so it would send the voice straight back, to that
// phone and to every other. While somebody talks, phones are sent a faint hiss in
// its place. Not silence: phones take that for a broken microphone, and warn.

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
  /** From any tap on the iPad: from then on the browser lets it play. */
  allow(): void
  close(): void
}

export const createTalkSpeaker = (options: {
  /** Phones are sent this in place of the microphone; null: the microphone again. */
  muffle: (hiss: MediaStreamTrack | null) => Promise<void>
  busy: (now: boolean) => void
  /** The iPad's own sound starts or stops, which is no news about the room. */
  ownSound: () => void
  openContext?: () => AudioContext | null
}): TalkSpeaker => {
  const openContext = options.openContext ?? ((): AudioContext | null => typeof AudioContext === 'undefined' ? null : new AudioContext())
  let context: AudioContext | null = null
  let hiss: MediaStreamTrack | null = null
  let now: { turn: Turn; began: number; lastArrival: number; packets: number; heard: boolean; saidAt: number; arrived: (() => Promise<Arrived | null>) | null; stop: () => void } | null = null
  let timer: ReturnType<typeof setInterval> | null = null
  let tail: ReturnType<typeof setTimeout> | null = null
  let muffled = false
  let closed = false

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

  const makeHiss = (own: AudioContext): MediaStreamTrack => {
    const samples = own.createBuffer(1, own.sampleRate, own.sampleRate)
    const data = samples.getChannelData(0)
    for (let index = 0; index < data.length; index++) data[index] = (Math.random() * 2 - 1) * HISS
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
      void options.muffle(null).catch(() => undefined)
    }
    rest()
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
    options.busy(false)
    if (muffled && !closed) tail = setTimeout(unmuffle, TAIL_MS)
    else unmuffle()
  }

  const look = async (): Promise<void> => {
    const looked = now
    if (!looked) return
    const got = await looked.arrived?.().catch(() => null) ?? null
    if (now !== looked) return
    const at = performance.now()
    if (got && got.packets > looked.packets) {
      looked.packets = got.packets
      looked.lastArrival = at
    }
    // A call or Siri took the sound: then nothing replaces the microphone either.
    if (!plays() || at - looked.lastArrival > GONE_MS || at - looked.began > TALK_LIMIT_MS) return finish()
    const heard = looked.packets > 0 && at - looked.lastArrival < STALE_MS
    if (heard !== looked.heard || at - looked.saidAt >= SAY_MS) say(heard)
  }

  return {
    begin: async turn => {
      if (closed) return false
      if (now) {
        turn.say({ type: 'talk-refused', id: turn.id, why: 'busy' })
        return false
      }
      const at = performance.now()
      const mine = now = { turn, began: at, lastArrival: at, packets: 0, heard: false, saidAt: at, arrived: null, stop: () => undefined }
      if (tail) clearTimeout(tail)
      tail = null
      options.busy(true)
      const refuse = (why: 'tap' | 'failed'): false => {
        if (now === mine) {
          turn.say({ type: 'talk-refused', id: turn.id, why })
          finish()
        }
        return false
      }
      if (!await start()) return refuse('tap')
      if (now !== mine) return false
      try {
        // Before the first word can be heard here.
        hiss ??= makeHiss(context!)
        if (!muffled) options.ownSound()
        muffled = true
        await options.muffle(hiss)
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
    allow: () => { if (!now && !closed) void start().then(rest) },
    close: () => {
      closed = true
      finish()
      unmuffle()
      hiss?.stop()
      void context?.close().catch(() => undefined)
      context = null
    }
  }
}
