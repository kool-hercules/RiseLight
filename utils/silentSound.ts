const WATCHED_MS = 1_000

/**
 * Whether a microphone gives nothing at all: every sample exactly zero for a
 * second. A working one never does, however quiet the room, but one the system
 * took for a call can stay that way afterwards, still "live". False when that
 * can't be told.
 */
export const isSilent = async (track: MediaStreamTrack): Promise<boolean> => {
  if (typeof AudioContext === 'undefined') return false
  const context = new AudioContext()
  try {
    const analyser = context.createAnalyser()
    context.createMediaStreamSource(new MediaStream([track])).connect(analyser)
    const samples = new Float32Array(analyser.fftSize)
    void context.resume().catch(() => undefined)
    const before = context.currentTime
    for (let waited = 0; waited < WATCHED_MS; waited += 50) {
      await new Promise(resolve => setTimeout(resolve, 50))
      analyser.getFloatTimeDomainData(samples)
      if (samples.some(sample => sample !== 0)) return false
    }
    // One that never ran shows zeros too, and proves nothing.
    return context.state === 'running' && context.currentTime - before > WATCHED_MS / 2000
  } catch {
    return false
  } finally {
    void context.close().catch(() => undefined)
  }
}
