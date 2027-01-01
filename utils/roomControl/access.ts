import { sinceSharedMoment } from '../sharedMinute'

// Which phones may control this room, by our server's word. The iPad asks it,
// so a phone can't talk its way in, whatever its own page shows.

/** A change is made only on a list no older than this. Without internet, nobody makes one. */
export const FRESH_MS = 5 * 60_000
/**
 * Only telling how the light is needs less: whoever asks sees the room anyway. A
 * phone that watches asks all the time, so the list is renewed at the moment every
 * iPad asks our server (sharedMinute.ts), which is within the hour.
 */
const FRESH_TO_LOOK_MS = 60 * 60_000
/** Someone who isn't on the list may have just been let in. */
const LOOK_AGAIN_MS = 30_000
/** After no answer. */
const RETRY_MS = 2_000

export const createControlAccess = (ask: () => Promise<string[]>, now: () => number = () => performance.now()) => {
  let known: { devices: Set<string>; at: number } | null = null
  let askedAt = -Infinity
  let asking: Promise<boolean> | null = null
  /** True if there was an answer. */
  const refresh = (): Promise<boolean> => asking ??= (async () => {
    const at = askedAt = now()
    try {
      known = { devices: new Set(await ask()), at }
      return true
    } catch (cause) {
      // This iPad itself was removed: nobody's list any more.
      if ([401, 403, 404, 410].includes((cause as { status?: number } | null)?.status ?? 0)) known = { devices: new Set(), at }
      return false
    } finally {
      asking = null
    }
  })()

  return {
    /** Null if that can't be found out now. */
    may: async (device: string, toChange: boolean): Promise<boolean | null> => {
      const old = (): number => known ? now() - known.at : Infinity
      const most = toChange ? FRESH_MS : FRESH_TO_LOOK_MS
      const stale = old() > (toChange ? most : Math.min(most, sinceSharedMoment()))
      const due = stale || !known?.devices.has(device)
      if (due && now() - askedAt >= (stale ? RETRY_MS : LOOK_AGAIN_MS)) await refresh()
      else if (due && asking) await asking
      return known && old() <= most ? known.devices.has(device) : null
    },
    /** This iPad is another room's now, or nobody's. */
    forget: (): void => {
      known = null
      askedAt = -Infinity
    }
  }
}
export type ControlAccess = ReturnType<typeof createControlAccess>
