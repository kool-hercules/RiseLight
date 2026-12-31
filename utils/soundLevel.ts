/** The quietest peak that moves the level, a quiet room's, and the loudest it tells apart, in dB of full scale. */
const QUIET_DB = -80
const LOUD_DB = -25

/** How high a peak (1 is full scale) stands on the level, 0 to 1. Digital silence never moves it. */
export const levelOf = (peak: number): number =>
  peak > 0 ? Math.min(1, Math.max(0, (20 * Math.log10(peak) - QUIET_DB) / (LOUD_DB - QUIET_DB))) : 0

/** So many looks without a level in a row: nothing plays. */
export const LEVEL_MISSES = 3
