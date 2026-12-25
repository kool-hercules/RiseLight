/** How long a screen somebody has just opened, or acted on, is kept quick. */
export const QUICK_FOR_MS = 5 * 60_000
/** After that it may have been left open all night, and each look counts against a monthly limit. */
export const SLOW_POLL_MS = 60_000

// Either way in time: the clock may have been set back.
export const pollDelay = (since: number, quick: number): number =>
  Math.abs(Date.now() - since) < QUICK_FOR_MS ? quick : SLOW_POLL_MS
