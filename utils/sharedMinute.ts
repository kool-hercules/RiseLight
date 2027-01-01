// The server's database sleeps after five quiet minutes, and its hours are
// limited. Whatever asks it now and then without anybody tapping does so at the
// same moment, just after its own job (expire-sitters.ts, every quarter of an
// hour) has woken it. Otherwise each would wake it, and keep it awake, once more.

const HOUR_MS = 60 * 60_000
export const QUARTER_MS = 15 * 60_000
/** How long after the full hour, or quarter, by our server's clock. */
export const SHARED_MOMENT_MS = 30_000

/** By how much our server's clock is ahead of this device's, once that is known. */
let behind = 0
/** Our server's time, where a device has heard it. */
export const heardServerTime = (now: number): void => { behind = now - Date.now() }

/** How long since the last shared moment. */
export const sinceSharedMoment = (every = HOUR_MS): number => (Date.now() + behind - SHARED_MOMENT_MS) % every
/** How long until the next one: for a timer, set again each time. Never longer than `every`. */
export const untilSharedMoment = (every = HOUR_MS): number => every - sinceSharedMoment(every)
