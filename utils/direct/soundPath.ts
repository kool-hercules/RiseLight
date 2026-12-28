// Which path to play, by the sound that really arrives and never by what a
// connection says about itself: one can stay "connected" while carrying
// nothing. Pure rules; times are milliseconds from any steady clock.

/** No new sound for this long means the path has stopped. */
export const STALE_MS = 400
/** Direct must have been steady for this long before it is trusted again. */
export const FIRST_HOLD_MS = 5_000
export const LONGEST_HOLD_MS = 5 * 60_000
/** After this long on direct without trouble, its record is clean again. */
export const FORGIVE_MS = 10 * 60_000

export interface Arrived {
  packets: number
  /** Samples decoded from what arrived. A receiver keeps making some up for a dead stream, and those prove nothing. */
  samples: number | null
}

/** Did sound really arrive on one path? Fed the receiver's running totals. */
export const createArrival = (staleAfter = STALE_MS) => {
  let before: Arrived | null = null
  let last: number | null = null
  let since = 0
  const fresh = (now: number): boolean => last !== null && now - last <= staleAfter
  return {
    record: (now: number, totals: Arrived | null): void => {
      // No answer in time says nothing about the sound.
      if (!totals) return
      const previous = before
      before = totals
      if (!previous || totals.packets <= previous.packets) return
      if (totals.samples !== null && totals.samples <= (previous.samples ?? 0)) return
      if (!fresh(now)) since = now
      last = now
    },
    fresh,
    /** How long it has arrived without a break. */
    steadyFor: (now: number): number => fresh(now) ? now - since : 0,
    lastAt: (): number | null => last
  }
}
export type Arrival = ReturnType<typeof createArrival>

/** How far direct is trusted, kept for as long as the page is open: longer waits each time it lets us down. */
export const createTrust = () => {
  let hold = 0
  let playingSince: number | null = null
  return {
    /** How long direct must be steady before moving to it. None until it has failed once. */
    hold: (): number => hold,
    started: (now: number): void => { playingSince = now },
    /** Call it now and then while direct plays. */
    settle: (now: number): void => {
      if (playingSince !== null && now - playingSince >= FORGIVE_MS) hold = 0
    },
    failed: (): void => {
      playingSince = null
      hold = Math.min(LONGEST_HOLD_MS, hold ? hold * 3 : FIRST_HOLD_MS)
    }
  }
}
export type Trust = ReturnType<typeof createTrust>

const inbound = (report: RTCStatsReport): Arrived | null => {
  for (const stat of report.values()) {
    if (stat.type !== 'inbound-rtp') continue
    const { packetsReceived, totalSamplesReceived, concealedSamples } = stat as Record<string, number | undefined>
    return {
      packets: packetsReceived ?? 0,
      samples: totalSamplesReceived === undefined ? null : totalSamplesReceived - (concealedSamples ?? 0)
    }
  }
  return null
}

/** What a receiver has got so far. Null if it can't say in time. */
export const arrivedOn = async (receiver: RTCRtpReceiver | null): Promise<Arrived | null> => {
  if (!receiver) return null
  try {
    return inbound(await receiver.getStats())
  } catch {
    return null
  }
}
