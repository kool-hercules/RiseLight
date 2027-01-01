import { createFrameCount } from '../frameCount'
import { createHearing, MOMENT_MS } from './hearing'
import { soundMoment, type LoudSound } from './loudRule'
import { createMotionRule, LOOK_MS, MOTION_HEIGHT, MOTION_WIDTH } from './motionRule'
import { createNoticeLimits, type Notice } from './noticeLimits'
import { createPace, LOST_MS } from './pace'
import type { Told } from './sendNotice'

// Listens and looks on the nursery iPad itself while no phone watches. Nothing it
// hears or sees leaves this file: only the word 'sound' or 'motion' does.
//
// The browser's own filters and analysers do the work on the sound, ten times a second.
// Nothing is connected to the speaker.

/** The most samples an analyser keeps. */
const KEPT_SAMPLES = 32_768
/** So many moments at once: a timer that is up to half a second late misses nothing. */
const MOST_MOMENTS = 5
const RESUME_EVERY_MS = 2_000
/** At dusk it changes again and again, and each change is a message to phones. */
const DARK_LASTS_MS = 60_000
/** A Butterworth filter, in the decibels Web Audio wants. */
const FLAT = -3.01

/** What the two halves of soundMoment() are read from. */
export const splitSound = (context: BaseAudioContext, source: AudioNode): { forLevel: AudioNode; forPitch: AudioNode } => {
  const without = (below: number): AudioNode => {
    const filter = context.createBiquadFilter()
    filter.type = 'highpass'
    filter.frequency.value = below
    filter.Q.value = FLAT
    source.connect(filter)
    return filter
  }
  return { forLevel: without(400), forPitch: without(200) }
}

/** Whether each gives anything. Null for the first few seconds of a new track. */
export interface NoticeState {
  hears: boolean | null
  /** 'dark': the camera works, but there is too little light to see anything move. */
  sees: boolean | 'dark' | null
}

export interface RoomNoticeOptions {
  /** A phone is watching or listening. */
  watched: () => boolean
  /** A parent's voice sounds in the room, or did until a moment ago. */
  ownVoice: () => boolean
  /** What became of it. */
  tell: (notice: Notice) => Promise<Told>
  /** At first, and whenever it changes. */
  onState: (state: NoticeState) => void
}

type Kind = 'audio' | 'video'

export interface RoomNotice {
  /**
   * A copy of the microphone or camera, in place of the last one; null for none. Whoever lent it
   * stops it. What is known of the room, and what was told, outlives the track.
   */
  use: (kind: Kind, track: MediaStreamTrack | null) => void
  /** This iPad's own sound started, stopped or changed: gets to know the room afresh, or it would tell of itself. */
  relearn: () => void
  /** The camera was changed: what it gives now can't be compared with what it gave before. */
  lookAfresh: () => void
  /** The internet is back: a sound it kept from phones is told now, if it goes on. */
  backOnline: () => void
  stop: () => void
}

export const createRoomNotice = ({ watched, ownVoice, tell, onState }: RoomNoticeOptions): RoomNotice => {
  const hearing = createHearing()
  const motion = createMotionRule()
  const limits = createNoticeLimits()
  const now = (): number => performance.now()
  const looked = createPace(LOOK_MS)
  let seenAt = -Infinity
  /** Since when each is in use. */
  const usedFrom: Record<Kind, number | null> = { audio: null, video: null }
  const stops: Partial<Record<Kind, () => void>> = {}
  let said = ''
  let dark = false
  /** Since when the light is another than was said. */
  let darkChanged: number | null = null

  const works = (track: MediaStreamTrack): boolean => track.readyState === 'live' && !track.muted

  const listen = (track: MediaStreamTrack): (() => void) => {
    const context = new AudioContext()
    const { forLevel, forPitch } = splitSound(context, context.createMediaStreamSource(new MediaStream([track])))
    const [level, pitch] = [forLevel, forPitch].map(node => {
      const analyser = context.createAnalyser()
      analyser.fftSize = KEPT_SAMPLES
      node.connect(analyser)
      return { analyser, samples: new Float32Array(analyser.fftSize) }
    })
    const length = Math.floor(context.sampleRate / 10)
    /** Up to where it was heard, in tenths of a second on the sound's own clock. */
    let heard = 0
    let resumedAt = -Infinity
    const timer = setInterval(() => {
      // iOS stops it for a call. It may need several tries, and never a tap while the microphone is on.
      if (context.state !== 'running') {
        if (now() - resumedAt < RESUME_EVERY_MS) return
        resumedAt = now()
        return void context.resume().catch(() => undefined)
      }
      const until = Math.floor(context.currentTime * 1_000 / MOMENT_MS)
      const fresh = Math.min(until - heard, MOST_MOMENTS, Math.floor(KEPT_SAMPLES / length))
      heard = until
      if (fresh <= 0) return
      for (const { analyser, samples } of [level, pitch]) analyser.getFloatTimeDomainData(samples)
      // A working microphone never gives exactly nothing.
      if (!works(track) || level.samples.subarray(-length * fresh).every(sample => sample === 0)) return
      hearing.hear(Array.from({ length: fresh }, (_, at) => {
        const [from, to] = [KEPT_SAMPLES - (fresh - at) * length, KEPT_SAMPLES - (fresh - at - 1) * length]
        return soundMoment(level.samples.subarray(from, to), pitch.samples.subarray(from, to), context.sampleRate)
      }), now(), ownVoice())
    }, MOMENT_MS)
    return () => {
      clearInterval(timer)
      void context.close().catch(() => undefined)
    }
  }

  const see = (track: MediaStreamTrack): (() => void) => {
    const picture = document.createElement('video')
    Object.assign(picture, { muted: true, playsInline: true, srcObject: new MediaStream([track]) })
    // Safari may not play one that isn't in the page.
    Object.assign(picture.style, { position: 'fixed', width: '1px', height: '1px', opacity: '0', pointerEvents: 'none' })
    picture.setAttribute('aria-hidden', 'true')
    document.body.append(picture)
    const canvas = document.createElement('canvas')
    Object.assign(canvas, { width: MOTION_WIDTH, height: MOTION_HEIGHT })
    const drawing = canvas.getContext('2d', { willReadFrequently: true })
    const count = createFrameCount()
    count.follow(picture)
    let shown = 0
    const timer = setInterval(() => {
      if (picture.paused) void picture.play().catch(() => undefined)
      const frames = count.frames(picture)
      // Where they can't be counted, nobody can say that the picture isn't frozen.
      if (!drawing || !works(track) || picture.readyState < 2 || frames === null || frames === shown) return
      shown = frames
      drawing.drawImage(picture, 0, 0, MOTION_WIDTH, MOTION_HEIGHT)
      const { data } = drawing.getImageData(0, 0, MOTION_WIDTH, MOTION_HEIGHT)
      const grey = new Float32Array(MOTION_WIDTH * MOTION_HEIGHT)
      for (let at = 0; at < grey.length; at++) grey[at] = 0.299 * data[at * 4] + 0.587 * data[at * 4 + 1] + 0.114 * data[at * 4 + 2]
      if (now() - seenAt > LOST_MS) motion.forgetRecent()
      seenAt = now()
      looked.came(1, seenAt)
      motion.look(grey)
    }, LOOK_MS)
    return () => {
      clearInterval(timer)
      count.stop()
      picture.srcObject = null
      picture.remove()
    }
  }

  const gives = (kind: Kind, works: boolean): boolean | null => {
    const from = usedFrom[kind]
    if (from === null) return false
    return works || (now() - from <= LOST_MS + 1_000 ? null : false)
  }
  const isDark = (): boolean => {
    const is = motion.dark()
    if (is === dark) darkChanged = null
    else if (now() - (darkChanged ??= now()) >= DARK_LASTS_MS) [dark, darkChanged] = [is, null]
    return dark
  }
  const say = (): NoticeState & { sound: LoudSound | null } => {
    const { hears: isHeard, sound } = hearing.look(now())
    const [hears, sees] = [gives('audio', isHeard), gives('video', looked.keepsUp(now()))]
    // Nothing was said of the light yet.
    if (!sees) [dark, darkChanged] = [motion.dark(), null]
    const state: NoticeState = { hears, sees: sees && isDark() ? 'dark' : sees }
    if (JSON.stringify(state) !== said) {
      said = JSON.stringify(state)
      onState(state)
    }
    return { ...state, sound }
  }
  const decide = (): void => {
    const { hears, sees, sound } = say()
    if (watched()) return limits.startAfresh()
    const notice = limits.look(hears ? sound : null, Boolean(sees) && motion.moves(), now() / 1_000)
    if (notice) void tell(notice).then(told => { if (told !== 'told' && notice === 'sound') limits.untold(told === 'no answer') })
  }
  const timer = setInterval(decide, 1_000)

  const use = (kind: Kind, track: MediaStreamTrack | null): void => {
    stops[kind]?.()
    stops[kind] = undefined
    usedFrom[kind] = track && now()
    ;(kind === 'audio' ? hearing : looked).startOver()
    if (track) stops[kind] = kind === 'audio' ? listen(track) : see(track)
    say()
  }
  return {
    use,
    relearn: hearing.relearn,
    lookAfresh: motion.forgetRecent,
    backOnline: limits.backOnline,
    stop: () => {
      clearInterval(timer)
      use('audio', null)
      use('video', null)
    }
  }
}
