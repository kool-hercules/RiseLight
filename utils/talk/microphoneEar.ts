/** A third of a second, more than lies between two looks: no sound falls between them. */
const SAMPLES = 16_384
/** A working microphone gives something in every one of these, however quiet the room. */
const QUIET_MS = 1_000

/**
 * Whether the iPad's own microphone gives anything, listened to right here: while a
 * parent talks it isn't sent, so nothing else can tell. A dead one gives exact
 * zeros. Whatever can't be told counts as dead.
 */
export const createMicrophoneEar = (context: AudioContext, microphone: () => MediaStreamTrack | null) => {
  let analyser: AnalyserNode | null = null
  const samples = new Float32Array(SAMPLES)
  let track: MediaStreamTrack | null = null
  let source: MediaStreamAudioSourceNode | null = null
  let gaveAt = -Infinity
  let lookedAt = 0

  const close = (): void => {
    source?.disconnect()
    source = track = analyser = null
    gaveAt = -Infinity
  }
  return {
    /** One look. It may be another microphone than at the last one: phones come and go, and it is opened anew. */
    isAlive: (): boolean => {
      try {
        const current = microphone()
        if (current !== track) {
          close()
          if (current) {
            source = context.createMediaStreamSource(new MediaStream([current]))
            // A new one: the last one's sound would stay in it for a while.
            analyser = context.createAnalyser()
            analyser.fftSize = SAMPLES
            source.connect(analyser)
            track = current
            lookedAt = context.currentTime
          }
        }
        // Without its clock running it only repeats what it heard before.
        if (analyser && track && context.currentTime > lookedAt) {
          lookedAt = context.currentTime
          analyser.getFloatTimeDomainData(samples)
          if (samples.some(sample => sample !== 0)) gaveAt = performance.now()
        }
      } catch {
        close()
      }
      return performance.now() - gaveAt < QUIET_MS
    },
    close
  }
}
export type MicrophoneEar = ReturnType<typeof createMicrophoneEar>
