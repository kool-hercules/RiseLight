// The two decisions the design rests on, as pure code: which path to play, and
// whether the parent can really hear the nursery. Neither looks at a
// connection state. Times are milliseconds from any monotonic clock.

/** No new audio for this long means the path has stopped. */
export const STALE_MS = 400
/** How long the parent goes without real sound before the alarm (as in the app today). */
export const ALARM_MS = 30_000
/** At or below this a microphone is sending digital zero, not a quiet room. */
export const DEAD_MIC_DBFS = -100
/** How long digital zero, or missing heartbeats, count as a glitch. */
export const MIC_GRACE_MS = 10_000

/**
 * Did audio really arrive on one path? Fed the receiver's running totals.
 * `realSamples` leaves out samples the jitter buffer made up to hide a gap:
 * those keep coming for a dead stream, so they prove nothing.
 */
export class PathEvidence {
  constructor() { this.reset() }
  reset() {
    this.previous = null
    this.lastArrival = null
    this.runSince = null
  }
  sample(now, totals) {
    const before = this.previous
    this.previous = totals
    if (!totals || !before) return
    if (totals.packets > before.packets && totals.realSamples > before.realSamples) {
      if (this.lastArrival === null || now - this.lastArrival > STALE_MS) this.runSince = now
      this.lastArrival = now
    }
  }
  fresh(now) { return this.lastArrival !== null && now - this.lastArrival <= STALE_MS }
  /** How long audio has arrived without a break. */
  steadyFor(now) { return this.fresh(now) ? now - this.runSince : 0 }
}

/**
 * Is the nursery's microphone alive? The nursery reports its raw level once a
 * second, on every path. A quiet room still has a noise floor; a muted, seized
 * or crashed microphone sends exact zeros while packets keep flowing.
 */
export class MicTruth {
  constructor() {
    this.lastBeat = null
    this.lastAlive = null
  }
  beat(now, { level, live }) {
    this.lastAlive ??= now
    this.lastBeat = now
    if (live && level > DEAD_MIC_DBFS) this.lastAlive = now
  }
  ok(now) {
    // An older nursery sends no heartbeats: arriving audio is all there is.
    if (this.lastBeat === null) return true
    return now - this.lastBeat <= MIC_GRACE_MS && now - this.lastAlive <= MIC_GRACE_MS
  }
}

/**
 * Which path to play. Leaves a stopped path at once, but returns to direct only
 * after it has been steady for a while, and longer each time it lets us down.
 */
export class PathChooser {
  constructor({ hold = 5_000, maxHold = 300_000, forgive = 600_000 } = {}) {
    Object.assign(this, { baseHold: hold, hold, maxHold, forgive })
    this.active = null
    this.since = null
  }
  update(now, direct, livekit) {
    const next = this.pick(now, direct, livekit)
    if (next === this.active) {
      if (this.active === 'direct' && now - this.since > this.forgive) this.hold = this.baseHold
      return null
    }
    const from = this.active
    if (from === 'direct') this.hold = Math.min(this.maxHold, this.hold * 3)
    this.active = next
    this.since = now
    return { from, to: next }
  }
  pick(now, direct, livekit) {
    if (this.active === 'direct') return !direct.fresh(now) && livekit.fresh(now) ? 'livekit' : 'direct'
    if (this.active === 'livekit') {
      if (!livekit.fresh(now) && direct.fresh(now)) return 'direct'
      return direct.steadyFor(now) >= this.hold ? 'direct' : 'livekit'
    }
    return direct.fresh(now) ? 'direct' : livekit.fresh(now) ? 'livekit' : null
  }
}

/** One alarm for both paths. `hearing` is all three facts together. */
export class SoundAlarm {
  constructor(threshold = ALARM_MS) {
    this.threshold = threshold
    this.lastHeard = null
    this.alerting = false
  }
  /** The parent expects sound from now on, even if none ever comes. */
  arm(now) { this.lastHeard ??= now }
  update(now, { arriving, micOk, playing }) {
    const hearing = Boolean(arriving && micOk && playing)
    if (hearing) {
      this.lastHeard = now
      if (!this.alerting) return null
      this.alerting = false
      return 'cleared'
    }
    if (this.lastHeard === null || this.alerting || now - this.lastHeard < this.threshold) return null
    this.alerting = true
    return 'alarm'
  }
}
