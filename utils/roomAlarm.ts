// When a room's alarm rings, and the sound it makes. A room is "lost" when no
// real sound has arrived for 2 minutes (soundEvidence.ts), whichever path it
// should have come by and whether or not the parent is hearing that room.

/** Looks this far apart mean the page itself was stopped: hidden, or the device asleep. */
const GAP_MS = 5_000
/** After which the room gets this long to be heard again before it counts as lost. */
export const GRACE_MS = 8_000

/** Rings until the room is no longer lost. */
export const createAlarmRule = (begin: number) => {
  let looked = begin
  let gapAt = -Infinity
  let lostFrom: { at: number; afterGap: boolean } | null = null
  let ringing = false
  return {
    /**
     * One look at the room, about every second. Returns whether the alarm rings.
     * `ready`: before this look the browser let it sound. A page that slept before
     * that has rung for nobody yet, so the room gets its moment again. Never once it
     * could sound: where looks are always far apart, the ring would never come.
     */
    look(lost: boolean, now: number, ready = true): boolean {
      if (now - looked > GAP_MS) {
        gapAt = now
        if (!ready) {
          lostFrom = null
          ringing = false
        }
      }
      looked = now
      if (!lost) {
        lostFrom = null
        ringing = false
        return false
      }
      lostFrom ??= { at: now, afterGap: now - gapAt < GAP_MS }
      if (!lostFrom.afterGap || now - lostFrom.at >= GRACE_MS) ringing = true
      return ringing
    }
  }
}

const LOOP_S = 1.6
const BEEPS_S = [0, 0.22, 0.44]
const BEEP_S = 0.16
/** Two rooms ringing at once can be told apart. */
const PITCHES_HZ = [880, 1175]
const START_LEVEL = 0.25
const FULL_LEVEL = 0.9
const FULL_AFTER_S = 8

/** Three beeps, over and over, louder for the first seconds. */
export const alarmWave = (rate: number, pitch: number): Float32Array<ArrayBuffer> => {
  const wave = new Float32Array(Math.round(LOOP_S * rate))
  for (const from of BEEPS_S) {
    for (let index = 0; index < BEEP_S * rate; index++) {
      const time = index / rate
      const edge = Math.min(1, time / 0.008, (BEEP_S - time) / 0.008)
      // With overtones: a small speaker, and a sleeper, miss a pure tone.
      const turn = 2 * Math.PI * pitch * time
      wave[Math.round(from * rate) + index] = edge * (Math.sin(turn) + Math.sin(3 * turn) / 3 + Math.sin(5 * turn) / 5) * 0.8
    }
  }
  return wave
}

/**
 * Starts ringing; returns how to stop. One looping sound, so nothing has to run
 * on time to keep it going. It goes past every room's volume and mute.
 */
export const ring = (context: AudioContext, room: number): (() => void) => {
  const wave = alarmWave(context.sampleRate, PITCHES_HZ[room % PITCHES_HZ.length]!)
  const buffer = context.createBuffer(1, wave.length, context.sampleRate)
  buffer.copyToChannel(wave, 0)
  const source = context.createBufferSource()
  source.buffer = buffer
  source.loop = true
  const level = context.createGain()
  level.gain.setValueAtTime(START_LEVEL, context.currentTime)
  level.gain.linearRampToValueAtTime(FULL_LEVEL, context.currentTime + FULL_AFTER_S)
  source.connect(level)
  level.connect(context.destination)
  source.start()
  return () => {
    source.stop()
    source.disconnect()
    level.disconnect()
  }
}

/** The same as a sound file (16-bit WAV, one loop), for a player that isn't Web Audio. */
export const alarmFile = (room: number): Blob => {
  const rate = 22_050
  const wave = alarmWave(rate, PITCHES_HZ[room % PITCHES_HZ.length]!)
  const file = new DataView(new ArrayBuffer(44 + wave.length * 2))
  const text = (at: number, letters: string): void => { for (let i = 0; i < letters.length; i++) file.setUint8(at + i, letters.charCodeAt(i)) }
  text(0, 'RIFF'); file.setUint32(4, 36 + wave.length * 2, true); text(8, 'WAVEfmt ')
  file.setUint32(16, 16, true); file.setUint16(20, 1, true); file.setUint16(22, 1, true)
  file.setUint32(24, rate, true); file.setUint32(28, rate * 2, true); file.setUint16(32, 2, true); file.setUint16(34, 16, true)
  text(36, 'data'); file.setUint32(40, wave.length * 2, true)
  wave.forEach((sample, index) => file.setInt16(44 + index * 2, Math.max(-1, Math.min(1, sample)) * 32767, true))
  return new Blob([file.buffer], { type: 'audio/wav' })
}

/**
 * The ring through a media element: another way to the speaker, for a device
 * whose Web Audio may be what gives no sound. `start` may be refused before a tap.
 */
export const createElementRing = (room: number) => {
  let element: HTMLAudioElement | null = null
  let address: string | null = null
  let wanted = false
  const open = (): HTMLAudioElement => {
    if (element) return element
    address = URL.createObjectURL(alarmFile(room))
    element = new Audio(address)
    element.loop = true
    return element
  }
  return {
    /** Whether it plays now, as far as the browser says. */
    sounds: (): boolean => wanted && element !== null && !element.paused && !element.muted,
    /** Once a second while it rings: starts it, asks again where it was refused, and makes it louder at first. */
    start: async (): Promise<void> => {
      try {
        const own = open()
        own.volume = wanted ? Math.min(FULL_LEVEL, own.volume + (FULL_LEVEL - START_LEVEL) / FULL_AFTER_S) : START_LEVEL
        wanted = true
        own.muted = false
        if (own.paused) await own.play()
      } catch { /* Refused: `sounds` says so. */ }
    },
    /** From a tap, before it is needed: Safari then lets this element play later. */
    allow: async (): Promise<void> => {
      if (wanted || element) return
      try {
        const own = open()
        own.muted = true
        await own.play()
        if (!wanted) own.pause()
      } catch { /* Then a later tap may. */ }
    },
    stop: (): void => {
      wanted = false
      element?.pause()
    },
    close: (): void => {
      wanted = false
      element?.pause()
      if (address) URL.revokeObjectURL(address)
      element = address = null
    }
  }
}

/** The same three beeps once. Resolves when they are over. */
export const ringOnce = (context: AudioContext): Promise<void> => {
  const silence = ring(context, 0)
  return new Promise(resolve => setTimeout(() => {
    silence()
    resolve()
  }, (BEEPS_S.at(-1)! + BEEP_S + 0.2) * 1_000))
}
