/** Without enough of what should come within this long, it isn't working, and says so. */
export const LOST_MS = 5_000
const SHARE = 0.8

/**
 * Whether something that should come every so often really does. One now and then
 * isn't enough: on a slowed page, what is heard and seen has holes in it.
 */
export const createPace = (everyMs: number) => {
  let came: { at: number; count: number }[] = []
  return {
    came: (count: number, now: number): void => { came = [...came.filter(({ at }) => now - at < LOST_MS), { at: now, count }] },
    /** What came before is from another track, and proves nothing of the next. */
    startOver: (): void => { came = [] },
    keepsUp: (now: number): boolean =>
      came.reduce((sum, { at, count }) => now - at < LOST_MS ? sum + count : sum, 0) >= SHARE * LOST_MS / everyMs
  }
}
