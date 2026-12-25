/** The sound a microphone gave so far, before it was encoded. */
export interface AudioEnergy {
  energy: number
  duration: number
}

/**
 * How loud the microphone was since the last look (1 is full scale), from the
 * sender's own statistics. Exactly 0: it gave nothing at all, which a working
 * one never does, however quiet the room. Null where that can't be told.
 */
export const microphoneLevel = (report: RTCStatsReport, before: AudioEnergy | null): { level: number | null; energy: AudioEnergy | null } => {
  for (const stat of report.values()) {
    if (stat.type !== 'media-source' || stat.kind !== 'audio') continue
    const { totalAudioEnergy, totalSamplesDuration, audioLevel } = stat as Record<string, number | undefined>
    if (totalAudioEnergy === undefined || totalSamplesDuration === undefined) return { level: audioLevel ?? null, energy: null }
    const energy = { energy: totalAudioEnergy, duration: totalSamplesDuration }
    const passed = before ? energy.duration - before.duration : 0
    // The first look, or another microphone since.
    if (!before || passed <= 0 || energy.energy < before.energy) return { level: null, energy }
    return { level: Math.sqrt((energy.energy - before.energy) / passed), energy }
  }
  return { level: null, energy: null }
}
