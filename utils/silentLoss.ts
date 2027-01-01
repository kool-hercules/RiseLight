import { ARRIVAL_WINDOW_MS, createLossCount, createMissed, LEVEL_LAG_MS, RING_AFTER_MS, STEADY_MS, WARN_AFTER_MS, type SoundReceived } from './soundEvidence'

// A room that arrives while this device plays nothing of it. Such a loss is
// never forgotten because of a moment of sound: it waits while the room is
// nearly silent, and goes on when a loud second comes out as nothing.

/** What the repairs get before a loss that is already old is told or rings. */
const REPAIR_MS = 10_000
/** Known to be silent again this soon, it gets no more time for repairs. */
const SAME_LOSS_MS = 60_000
/** Loud seconds that come out as nothing before a repair counts as failed. The iPad's word may be 2 looks late. */
const FAILED_LOOKS = 3
const LATE_LOOKS_MS = 2_500

export const createSilentLoss = (begin: number) => {
  // From the last sound that was played until sound has stayed.
  const count = createLossCount(begin)
  /** From when a sound may have been missed: since the last one played, and since sound last stayed. */
  const missed = createMissed(begin)
  const missedSinceSteady = createMissed(begin)
  let lastPlayed = begin
  let playsSince: number | null = null
  /** This device was found to play nothing, and neither steady sound nor a loud second has ended that. */
  let open = false
  /** Since when that waits: a repair gave sound, and then the room went quiet. */
  let pausedAt: number | null = null
  let wasSilent = false
  /** There was sound since it was last known to play nothing. */
  let mended = false
  /** Loud seconds since the last sound that came out as nothing. */
  let nothings = 0
  let lastActive = -Infinity
  let repairsFrom = -Infinity
  /** At the last look the loss was old enough to tell, held back or not. */
  let wasDue = false
  /** Once it rings, this is the same loss until it is over. */
  let ringsSince: number | null = null

  let looked = begin
  /** At the last look it was lost here. */
  let wasActive = false

  const end = (): void => {
    open = false
    pausedAt = ringsSince = null
  }

  return {
    isActive: (): boolean => wasActive,
    /** Nothing could be known since the last look, and no loss was open: as if that time hadn't passed. */
    hold: (now: number): void => {
      const passed = now - looked
      looked = now
      count.hold(now)
      missed.look('fine', now, false)
      missedSinceSteady.look('fine', now, false)
      lastPlayed += passed
      if (playsSince !== null) playsSince += passed
      if (pausedAt !== null) pausedAt += passed
    },
    /** One look. `real`: real sound arrives. `slept`: the page was stopped before it. */
    look: (real: boolean, speaker: SoundReceived['speaker'], slept: boolean, now: number) => {
      looked = now
      const plays = real && (speaker?.plays ?? true)
      const quiet = real && speaker?.quiet === true
      const loud = speaker?.loud === true
      const silent = speaker?.silent === true
      const steady = count.look(plays, now)
      const found = plays || (quiet && !slept) ? 'fine' : slept || now - lastPlayed > LEVEL_LAG_MS ? 'missed' : 'unsure'
      missed.look(found, now, plays)
      missedSinceSteady.look(found, now, steady)

      const activeBefore = open && pausedAt === null
      // Not known to be silent any more: sound came, or the room was connected to anew.
      if (plays || (wasSilent && !silent)) {
        mended = true
        nothings = 0
      }
      wasSilent = silent
      if (loud && speaker?.zeros) nothings++
      if (nothings >= FAILED_LOOKS) mended = false
      if (plays) {
        if (playsSince === null || now - lastPlayed > ARRIVAL_WINDOW_MS) playsSince = now
        lastPlayed = now
      }
      if (silent) {
        open = true
        mended = false
      }
      if (open && plays && now - playsSince! >= STEADY_MS) end()
      else if (pausedAt !== null && loud && lastPlayed > pausedAt && now - lastPlayed <= LATE_LOOKS_MS) end()
      else if (open && !mended) pausedAt = null
      // Zeros without a word from the iPad: useRoomWatch takes those for a dead microphone.
      else if (open && !plays && !loud && (quiet || speaker?.zeros)) pausedAt ??= now

      const active = wasActive = open && pausedAt === null
      if (!active) wasDue = false
      else {
        const from = now - lastPlayed <= ARRIVAL_WINDOW_MS ? null
          : ringsSince ?? count.since(now) ?? (now - lastPlayed >= RING_AFTER_MS ? lastPlayed : null)
        const rings = from !== null && now - from >= RING_AFTER_MS
        // After a call or a sleep the last sound is long ago, but the repairs have only just begun.
        if ((silent && !activeBefore && now - lastActive >= SAME_LOSS_MS && ringsSince === null) || (slept && !wasDue)) repairsFrom = now
        lastActive = now
        wasDue = rings || now - lastPlayed >= WARN_AFTER_MS
        if (now - repairsFrom >= REPAIR_MS) {
          if (rings) ringsSince = from
          return {
            active, heardAgain: now - lastPlayed <= ARRIVAL_WINDOW_MS, missedSince: missed.since(),
            /** Counts for the message and the ring. Null while the repairs have their time. */
            loss: { lastPlayed, goneSince: from, missedSinceSteady: missedSinceSteady.since() }
          }
        }
      }
      return { active, heardAgain: now - lastPlayed <= ARRIVAL_WINDOW_MS, missedSince: missed.since(), loss: null }
    }
  }
}
